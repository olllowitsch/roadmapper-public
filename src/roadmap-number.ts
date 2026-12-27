export const maxRoadmapNumber = 2147483647;

export function isRoadmapNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= maxRoadmapNumber;
}
