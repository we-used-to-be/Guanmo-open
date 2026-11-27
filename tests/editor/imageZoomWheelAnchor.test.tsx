import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MarkdownPreview } from '@/components/editor/MarkdownPreview'

// The rendered rect of the zoomed image in a 1280x800 viewport with a 900x600 image.
const IMAGE_RECT = {
  left: 190,
  top: 100,
  width: 900,
  height: 600,
  right: 1090,
  bottom: 700,
  x: 190,
  y: 100,
  toJSON: () => ({}),
} as DOMRect

function stubReducedMotion() {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: /prefers-reduced-motion/.test(query),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList)
}

async function openZoom() {
  render(<MarkdownPreview content={'![锚点测试图](https://example.com/zoom-anchor.png)'} />)
  const previewImage = await screen.findByRole('img', { name: '锚点测试图' })
  fireEvent.click(previewImage)
  return waitFor(() => {
    const images = Array.from(document.querySelectorAll<HTMLImageElement>('img[alt="锚点测试图"]'))
    expect(images.length).toBeGreaterThan(1)
    const zoomed = images[images.length - 1]
    Object.defineProperty(zoomed, 'getBoundingClientRect', { configurable: true, value: () => IMAGE_RECT })
    return zoomed
  })
}

function readTransform(image: HTMLImageElement) {
  const transform = image.style.transform ?? ''
  const read = (name: string) => Number(new RegExp(`${name}\\((-?[\\d.]+)`).exec(transform)?.[1] ?? 0)
  return { x: read('translateX'), y: read('translateY'), scale: read('scale') }
}

describe('图片查看态滚轮缩放锚点', () => {
  beforeEach(() => {
    stubReducedMotion()
  })

  it('鼠标落在图片内时按鼠标落点补偿位移', async () => {
    const zoomed = await openZoom()

    // Inside the image, right of center and above it: dx = +260, dy = -100.
    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 900, clientY: 300 })

    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(Math.exp(0.24), 2))
    const { x, y } = readTransform(zoomed)
    // Keep the pixel under the pointer still: offset * (1 - scale ratio).
    expect(x).toBeCloseTo(260 * (1 - Math.exp(0.24)), 1)
    expect(y).toBeCloseTo(-100 * (1 - Math.exp(0.24)), 1)
  })

  it('鼠标落在图片外时按图片中心缩放，与底部缩放按钮一致', async () => {
    const zoomed = await openZoom()

    // Backdrop to the right of the image, and the bottom zoom toolbar area.
    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 1240, clientY: 400 })
    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 640, clientY: 770 })

    await waitFor(() => expect(readTransform(zoomed).scale).toBeGreaterThan(1.5))
    const anchored = readTransform(zoomed)
    expect(anchored.x).toBeCloseTo(0, 3)
    expect(anchored.y).toBeCloseTo(0, 3)

    // Zoom buttons take the same center-based path.
    fireEvent.click(screen.getByLabelText('放大图片'))
    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(Math.min(4, Number(anchored.scale.toFixed(2)) * 1.25), 2))
    const fromButton = readTransform(zoomed)
    expect(fromButton.x).toBe(0)
    expect(fromButton.y).toBe(0)
  })

  it('鼠标落在关闭按钮上仍按图片中心缩放，且不关闭查看态', async () => {
    const zoomed = await openZoom()

    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 1242, clientY: 38 })

    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(Math.exp(0.24), 2))
    // The wheel listener lives on the overlay that also owns the close button.
    expect(readTransform(zoomed).x).toBeCloseTo(0, 3)
    expect(screen.getByLabelText('关闭图片')).toBeInTheDocument()
  })

  it('滚轮缩放被遮罩消费，不会继续滚动预览', async () => {
    const zoomed = await openZoom()

    const notPrevented = fireEvent.wheel(zoomed, { deltaY: -120, clientX: 900, clientY: 300 })

    // dispatchEvent returns false once the overlay calls preventDefault.
    expect(notPrevented).toBe(false)
    // Control: the same event outside the overlay is not consumed.
    const previewImage = screen.getAllByRole('img', { name: '锚点测试图' })[0]
    expect(fireEvent.wheel(previewImage, { deltaY: -120, clientX: 900, clientY: 300 })).toBe(true)
  })

  it('缩放区间仍夹取在 50%–400%', async () => {
    const zoomed = await openZoom()

    for (let step = 0; step < 24; step += 1) {
      fireEvent.wheel(zoomed, { deltaY: -120, clientX: 640, clientY: 400 })
    }
    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(4, 2))

    for (let step = 0; step < 40; step += 1) {
      fireEvent.wheel(zoomed, { deltaY: 120, clientX: 640, clientY: 400 })
    }
    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(0.5, 2))
    expect(Number.isFinite(readTransform(zoomed).x)).toBe(true)
    expect(Number.isFinite(readTransform(zoomed).y)).toBe(true)
  })

  it('图片左边缘算图内，边缘外 1px 算图外', async () => {
    const zoomed = await openZoom()

    // Exactly on the left edge (190) stays anchored: dx = -450.
    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 190, clientY: 400 })

    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(Math.exp(0.24), 2))
    expect(readTransform(zoomed).x).toBeCloseTo(-450 * (1 - Math.exp(0.24)), 1)
  })

  it('图片边缘外 1px 落回中心缩放', async () => {
    const zoomed = await openZoom()

    fireEvent.wheel(zoomed, { deltaY: -120, clientX: 189, clientY: 400 })

    await waitFor(() => expect(readTransform(zoomed).scale).toBeCloseTo(Math.exp(0.24), 2))
    expect(readTransform(zoomed).x).toBeCloseTo(0, 3)
    expect(readTransform(zoomed).y).toBeCloseTo(0, 3)
  })
})
