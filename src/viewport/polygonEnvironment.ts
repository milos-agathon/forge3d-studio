import { DataUtils, SphericalHarmonics3, Vector3 } from "three";

/** Project a linear equirectangular image onto the diffuse spherical harmonics.
 * Average all texels in each angular bin so a small bright source retains its energy. */
export function diffuseEnvironment(data: Uint16Array | Float32Array, width: number, height: number, northFirst = true) {
  const linear = data instanceof Uint16Array ? DataUtils.fromHalfFloat : (value: number) => value;
  const sh = new SphericalHarmonics3();
  const basis: number[] = [];
  const direction = new Vector3(), radiance = new Vector3();
  const rows = Math.min(64, height), cols = Math.min(128, width);
  for (let row = 0; row < rows; row++) {
    const y0 = Math.floor(row * height / rows), y1 = Math.floor((row + 1) * height / rows);
    const theta = Math.PI * (y0 + y1) / (2 * height);
    const band = Math.cos(Math.PI * y0 / height) - Math.cos(Math.PI * y1 / height);
    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor(col * width / cols), x1 = Math.floor((col + 1) * width / cols);
      const phi = Math.PI * ((x0 + x1) / width - 1);
      direction.set(Math.cos(phi) * Math.sin(theta), (northFirst ? 1 : -1) * Math.cos(theta), Math.sin(phi) * Math.sin(theta));
      SphericalHarmonics3.getBasisAt(direction, basis);
      radiance.set(0, 0, 0);
      for (let y = y0; y < y1; y++) {
        for (let i = (y * width + x0) * 4, end = (y * width + x1) * 4; i < end; i += 4) {
          radiance.x += linear(data[i]);
          radiance.y += linear(data[i + 1]);
          radiance.z += linear(data[i + 2]);
        }
      }
      // Solid angle of the bin, divided by the number of texels in the sum.
      radiance.multiplyScalar(2 * Math.PI * band / (width * (y1 - y0)));
      sh.coefficients.forEach((value, i) => value.addScaledVector(radiance, basis[i]));
    }
  }
  return (normal: Vector3) => sh.getIrradianceAt(normal, radiance)
    .multiplyScalar(1 / Math.PI).clampScalar(0, Infinity).toArray();
}
