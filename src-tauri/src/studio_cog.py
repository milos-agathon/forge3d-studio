"""Read an exact COG image directory for the Studio preview and renderer."""

import math
import os
import re
from urllib.parse import urlsplit
from urllib.request import Request, url2pathname, urlopen


def cog_source(url):
    parts = urlsplit(url)
    if parts.scheme == "file":
        host = "//" + parts.netloc if parts.netloc.lower() not in ("", "localhost") else ""
        return host + url2pathname(parts.path)
    return parts.scheme + url[len(parts.scheme):]


def cog_byte_size(url):
    source = cog_source(url)
    if urlsplit(url).scheme == "file":
        size = os.path.getsize(source)
    else:
        request = Request(source, headers={"Range": "bytes=0-0", "Accept-Encoding": "identity"})
        with urlopen(request, timeout=10) as reply:
            match = re.fullmatch(r"bytes 0-0/(\d+)", reply.headers.get("Content-Range", ""))
            if reply.status != 206 or not match or len(reply.read(2)) != 1:
                raise RuntimeError("the COG server did not return a one-byte range and total length")
            size = int(match[1])
    if size <= 0:
        raise RuntimeError("the COG source is empty")
    return size


def dem_footprint(src, *, require_georef):
    """Use the full raster's footprint at every preview resolution."""
    transform = src.transform
    if require_georef and (not src.crs or transform == transform.identity()):
        raise RuntimeError("The GeoTIFF DEM is missing geographic metadata (a CRS and geotransform are required)")
    if not all(math.isfinite(value) for value in transform[:6]) or transform.determinant == 0:
        raise RuntimeError("The GeoTIFF DEM geotransform is invalid")
    origin = [transform.c, -transform.f]
    x_res, y_res = src.res
    span = [x_res * src.width, y_res * src.height]
    if not src.crs:
        return [0.0, 0.0], [float(src.width), float(src.height)], None
    if src.crs.is_geographic:
        from forge3d import gis
        from rasterio.warp import transform_bounds

        wgs84 = transform_bounds(src.crs, "EPSG:4326", *src.bounds)
        zone = gis.estimate_local_utm(wgs84)["crs"]
        left, bottom, right, top = transform_bounds(src.crs, zone, *src.bounds, densify_pts=21)
        return [0.0, 0.0], [right - left, top - bottom], 1.0
    if src.crs.is_projected:
        return origin, span, src.crs.linear_units_factor[1]
    if require_georef:
        raise RuntimeError("The GeoTIFF DEM needs a projected or geographic CRS")
    return origin, span, None


def cog_rasterio():
    try:
        import rasterio
    except ImportError as exc:
        raise RuntimeError(
            "Reading DEMs requires Rasterio. "
            "Run `python -m pip install rasterio` in Studio's Python environment."
        ) from exc
    return rasterio


def cog_path(url):
    source = cog_source(url)
    return "/vsicurl/" + source if urlsplit(url).scheme in ("http", "https") else source


def elevation_band(image):
    import numpy as np

    if image.driver != "GTiff":
        raise RuntimeError(f"Expected a GeoTIFF DEM. The source uses the {image.driver} driver.")
    interpretations = [color.name for color in image.colorinterp]
    bands = [band for band, color in enumerate(interpretations, start=1) if color in ("gray", "undefined")]
    if len(bands) != 1 or any(color not in ("gray", "undefined", "alpha") for color in interpretations):
        raise RuntimeError("Expected a single elevation band in the GeoTIFF DEM. Found bands: " + ", ".join(interpretations))
    band = bands[0]
    if np.dtype(image.dtypes[band - 1]).kind not in "iuf":
        raise RuntimeError("The GeoTIFF DEM elevation band must contain real numeric samples")
    return band


def elevation_metres_per_unit(unit):
    # GDAL band units describe scaled samples independently of horizontal CRS units.
    name = re.sub(r"[\s_()\-]+", " ", (unit or "").casefold()).strip()
    if name in ("", "m", "metre", "metres", "meter", "meters"):
        return 1.0
    if name in ("ft", "foot", "feet", "international foot", "international feet", "ft international", "foot international"):
        return 0.3048
    if name in ("ftus", "us ft", "ft us", "foot us", "us survey foot", "us survey feet", "ft us survey", "survey foot"):
        return 1200.0 / 3937.0
    metric = {"km": 1000.0, "cm": 0.01, "mm": 0.001}
    if name in metric:
        return metric[name]
    raise RuntimeError(f"Unsupported DEM elevation band unit {unit!r}")


def cog_info(url):
    import numpy as np

    rasterio = cog_rasterio()
    size = cog_byte_size(url)
    source = cog_path(url)
    compression_codes = {"LZW": 5, "JPEG": 7, "DEFLATE": 8, "ZSTD": 50000}

    def describe(image, level, band):
        tile_height, tile_width = image.block_shapes[band - 1]
        across = (image.width + tile_width - 1) // tile_width
        down = (image.height + tile_height - 1) // tile_height
        bits = image.tags(band, ns="IMAGE_STRUCTURE").get("NBITS") or 8 * np.dtype(image.dtypes[band - 1]).itemsize
        compression = compression_codes.get(image.compression.value.upper(), 0) if image.compression else 1
        return {
            "level": level, "width": image.width, "height": image.height,
            "tileWidth": tile_width, "tileHeight": tile_height, "tilesAcross": across, "tilesDown": down,
            "tiles": across * down, "compression": compression, "bitsPerSample": int(bits),
        }

    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
        with rasterio.open(source) as base:
            band = elevation_band(base)
            elevation_metres_per_unit(base.units[band - 1])
            dem_footprint(base, require_georef=True)
            levels = [describe(base, 0, band)]
            for index in range(len(base.overviews(band))):
                with rasterio.open(source, OVERVIEW_LEVEL=index) as image:
                    levels.append(describe(image, index + 1, band))
            return {
                "byteSize": size, "overviewCount": len(levels), "bounds": list(base.bounds),
                "streamable": True, "levels": levels, "totalTiles": sum(level["tiles"] for level in levels),
            }


def read_cog_overview(url, resolution):
    return read_dem_overview(cog_path(url), resolution, remote=True)


def read_dem_overview(source, resolution=None, *, remote=False, preview_error=None):
    """Decode physical elevations from the base raster or a suitable overview."""
    rasterio = cog_rasterio()
    # HTTP sources use internal IFDs and must not probe for sibling files.
    # Local previews read each block once. Keep GDAL's local block cache
    # bounded so it does not retain a second copy of a national DEM.
    options = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR"} if remote else {"GDAL_CACHEMAX": 32 * 1024 * 1024}
    with rasterio.Env(**options):
        with rasterio.open(source) as base:
            band = elevation_band(base) if remote else 1
            origin, span, units = dem_footprint(base, require_georef=remote)
            count = len(base.overviews(band))
            scale = base.scales[band - 1]
            offset = base.offsets[band - 1]
            metres_per_unit = elevation_metres_per_unit(base.units[band - 1])
            if not (math.isfinite(scale) and math.isfinite(offset)):
                raise RuntimeError("The GeoTIFF DEM elevation band has an invalid scale or offset")

            def read_grid(image):
                def read_pixels(window=None):
                    # The full-resolution band's encoding also applies to its overview IFDs.
                    masked = image.read(band, masked=True, out_dtype="float64", window=window)
                    raw = masked.data
                    raw[masked.mask] = float("nan")
                    raw *= scale
                    raw += offset
                    raw *= metres_per_unit
                    return raw

                if preview_error is None:
                    return read_pixels()
                if min(image.height, image.width) < resolution:
                    return sample_dem(read_pixels(), resolution, preview_error)
                return _sample_dem_windows(image.height, image.width, resolution, preview_error,
                    lambda first, last: read_pixels(rasterio.windows.Window(0, first, image.width, last - first)))

            metadata = {
                "width": base.width, "height": base.height, "bounds": list(base.bounds),
                "crs": str(base.crs), "originXz": origin, "spanXz": span, "spanMetresPerUnit": units,
                "extentMeters": [side * units for side in span] if units is not None else None,
                "geographic": bool(base.crs and base.crs.is_geographic),
                "overviewCount": count + 1,
            }
            # Open the actual overview IFD as the dataset. Forge3D 1.49's
            # read_tile(..., lod) can select the base IFD for an overview LOD.
            if resolution is not None:
                for index in reversed(range(count)):
                    with rasterio.open(source, OVERVIEW_LEVEL=index) as image:
                        if min(image.width, image.height) >= resolution:
                            return read_grid(image), index + 1, metadata
            return read_grid(base), 0, metadata


def _sample_dem_blocks(grid, out, empty_blocks, ys, xs):
    import numpy as np

    for j in range(out.shape[0]):
        for i in range(out.shape[1]):
            block = grid[ys[j]:max(ys[j] + 1, ys[j + 1]), xs[i]:max(xs[i] + 1, xs[i + 1])]
            good = block[np.isfinite(block)]
            empty_blocks[j, i] = not good.size
            if good.size:
                out[j, i] = good.mean()


def _sample_dem_windows(height, width, resolution, empty_message, read_rows):
    """Read a local viewport DEM in strips and retain its exact percentile ranks."""
    import numpy as np

    ys = np.linspace(0, height, resolution + 1).astype(int)
    xs = np.linspace(0, width, resolution + 1).astype(int)
    out = np.empty((resolution, resolution), dtype="float64")
    empty_blocks = np.empty(out.shape, dtype=bool)
    # Even an entirely finite image needs only this many values at each end for
    # the 0.01 and 99.99 percentiles and their neighboring interpolation ranks.
    keep = math.ceil((height * width - 1) * 0.0001) + 2
    low_tail = np.empty(0, dtype="float64")
    high_tail = np.empty(0, dtype="float64")
    count = 0
    rows_per_read = max(1, (4 * 1024 * 1024) // (width * 8))
    row = 0
    while row < resolution:
        start = ys[row]
        next_row = max(row + 1, np.searchsorted(ys, start + rows_per_read, side="right") - 1)
        grid = read_rows(start, ys[next_row])
        _sample_dem_blocks(grid, out[row:next_row], empty_blocks[row:next_row], ys[row:next_row + 1] - start, xs)
        row = next_row
        values = grid[np.isfinite(grid)]
        count += values.size
        if values.size > 2 * keep:
            values.partition((keep - 1, values.size - keep))
        low_values = values[:keep] if values.size > 2 * keep else values
        high_values = values[-keep:] if values.size > 2 * keep else values
        low_tail = np.sort(np.concatenate((low_tail, low_values)))[:keep].copy()
        high_tail = np.sort(np.concatenate((high_tail, high_values)))[-keep:].copy()

    if not count:
        raise RuntimeError(empty_message)
    low_rank, high_rank = (count - 1) * (np.asarray([0.01, 99.99]) / 100.0)
    low_index = math.floor(low_rank)
    high_index = math.floor(high_rank) - (count - high_tail.size)
    low = np.quantile(low_tail[low_index:low_index + 2], low_rank - low_index)
    high = np.quantile(high_tail[high_index:high_index + 2], high_rank - math.floor(high_rank))
    outliers = int(np.count_nonzero(low_tail < low) + np.count_nonzero(high_tail > high))
    return _finish_dem_sample(out, empty_blocks, low, high, outliers)


def sample_dem(grid, resolution, empty_message):
    """Sample a newly decoded DEM, reusing its storage after computing block means."""
    import numpy as np

    height, width = grid.shape
    ys = np.linspace(0, height, resolution + 1).astype(int)
    xs = np.linspace(0, width, resolution + 1).astype(int)
    out = np.empty((resolution, resolution), dtype="float64")
    empty_blocks = np.empty(out.shape, dtype=bool)
    _sample_dem_blocks(grid, out, empty_blocks, ys, xs)
    # Percentiles need the same finite elevations, but they no longer need
    # their original positions. Compact them with a bounded temporary buffer.
    values = grid.reshape(-1)
    chunk_size = 262_144
    count = 0
    for start in range(0, values.size, chunk_size):
        chunk = values[start:start + chunk_size]
        finite = chunk[np.isfinite(chunk)]
        values[count:count + finite.size] = finite
        count += finite.size
    if not count:
        raise RuntimeError(empty_message)
    values = values[:count]
    low, high = np.percentile(values, [0.01, 99.99], overwrite_input=True)
    outliers = int(np.count_nonzero(values < low) + np.count_nonzero(values > high))
    return _finish_dem_sample(out, empty_blocks, low, high, outliers)


def _finish_dem_sample(out, empty_blocks, low, high, outliers):
    import numpy as np

    out[empty_blocks] = low
    np.clip(out, low, high, out=out)
    if np.float32(low) == np.float32(high):
        # A single centimetre bin represents a datum plane. Across a rounding
        # boundary, retain the clipped metre samples so local relief survives.
        heights = ([float(low)] * out.size if round(float(low), 2) == round(float(high), 2)
                   else out.ravel().tolist())
    else:
        heights = [round(float(value), 2) for value in out.ravel()]
    return {
        "ok": True, "resolution": out.shape[0],
        "minElevation": float(low), "maxElevation": float(high),
        "heights": heights,
        "outliers": outliers,
    }
