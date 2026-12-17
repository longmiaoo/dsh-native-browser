/** Bound the first animation frame so a delayed browser frame cannot skip all intermediate positions. */
export function pointerMotionProgress(elapsedMs: number, durationMs: number, firstFrame = false): number {
  const t = Math.min(1, Math.max(0, elapsedMs / durationMs));
  return firstFrame ? Math.max(0.05, Math.min(0.5, t)) : t;
}
