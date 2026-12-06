/// <reference lib="webworker" />
import type { TerrainMaterialImage } from "@forge3d/web";

export interface DrapeMipRequest {
  kind: "drape-mip";
  image: TerrainMaterialImage;
  level: number;
}

const srgbToLinear = Float64Array.from({ length: 256 }, (_, byte) => {
  const channel = byte / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
});

function encode(channel: number) {
  const srgb = channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
  return Math.round(255 * srgb);
}

function halve({ width: sourceWidth, height: sourceHeight, data: source }: TerrainMaterialImage): TerrainMaterialImage {
  const width = Math.max(1, Math.floor(sourceWidth / 2));
  const height = Math.max(1, Math.floor(sourceHeight / 2));
  const scaleX = sourceWidth / width;
  const scaleY = sourceHeight / height;
  const data = new Uint8Array(width * height * 4);
  const area = scaleX * scaleY;

  for (let y = 0; y < height; y++) {
    const top = y * scaleY, bottom = Math.min((y + 1) * scaleY, sourceHeight);
    for (let x = 0; x < width; x++) {
      const left = x * scaleX, right = Math.min((x + 1) * scaleX, sourceWidth);
      let red = 0, green = 0, blue = 0;
      for (let row = Math.floor(top); row < Math.ceil(bottom); row++) {
        const weightY = Math.min(row + 1, bottom) - Math.max(row, top);
        for (let col = Math.floor(left); col < Math.ceil(right); col++) {
          const weight = weightY * (Math.min(col + 1, right) - Math.max(col, left));
          const i = (row * sourceWidth + col) * 4;
          red += srgbToLinear[source[i]] * weight;
          green += srgbToLinear[source[i + 1]] * weight;
          blue += srgbToLinear[source[i + 2]] * weight;
        }
      }
      const i = (y * width + x) * 4;
      data[i] = encode(red / area);
      data[i + 1] = encode(green / area);
      data[i + 2] = encode(blue / area);
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

const worker = self as unknown as DedicatedWorkerGlobalScope;
worker.onmessage = (event: MessageEvent<DrapeMipRequest>) => {
  // The caller has already made nodata alpha opaque and kept the underlying RGB.
  let { image, level } = event.data;
  for (; level > 0; level--) image = halve(image);
  worker.postMessage(image, [image.data.buffer as ArrayBuffer]);
};
