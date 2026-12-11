export const viewportSizes = [[1024, 640], [1440, 900], [1920, 1080]];
export const dpiScales = [1, 1.25, 1.5, 2];

export function accessibilityPassed({ recovery, layouts, reader, uia }) {
  const requiredLayoutsPassed = viewportSizes.every(([width, height]) => dpiScales.every(dpr =>
    layouts.some(lane => lane.width === width && lane.height === height && lane.dpr === dpr && lane.passed)));
  return recovery.restored && requiredLayoutsPassed && reader.passed && uia.ok && uia.unnamedInteractiveVisible === 0;
}
