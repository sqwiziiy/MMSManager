type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number }
export function positionCard(target: Box | null, width: number, height: number, viewport: {width: number; height: number}) {
  const edge = 10, gap = 13
  const clamp = (n: number, maximum: number) => Math.min(Math.max(edge, n), Math.max(edge, maximum - edge))
  const maxX = viewport.width - width, maxY = viewport.height - height
  if (!target) return { left: clamp(maxX / 2, maxX), top: clamp(maxY / 2, maxY) }
  const centeredX = clamp(target.left + (target.width - width) / 2, maxX)
  const centeredY = clamp(target.top + (target.height - height) / 2, maxY)
  if (target.bottom + gap <= maxY - edge) return {left:centeredX,top:target.bottom + gap}
  if (target.top - gap >= height + edge) return {left:centeredX,top:target.top-gap-height}
  if (target.right + gap <= maxX-edge) return {left:target.right+gap,top:centeredY}
  if (target.left - gap >= width + edge) return {left:target.left-gap-width,top:centeredY}
  return {left:centeredX,top:target.top > viewport.height-target.bottom ? edge : clamp(maxY,maxY)}
}
