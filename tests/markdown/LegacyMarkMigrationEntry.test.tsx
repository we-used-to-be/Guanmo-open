import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ open: vi.fn(), inspect: vi.fn(), commit: vi.fn(), invoke: vi.fn(), load: vi.fn(), prepare: vi.fn(), apply: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/hooks/useTauri', () => ({ openFileDialog: mocks.open, inspectLegacyMarkCandidate: mocks.inspect, commitLegacyMarkMigration: mocks.commit }))
vi.mock('@/services/readingMarks', () => ({ loadReadingMarks: mocks.load, decodeReadingMarkRow: (row: unknown) => row }))
vi.mock('@/services/legacyMarkMigration', () => ({ prepareLegacyMarkMigration: mocks.prepare }))
vi.mock('@/stores/readingMarksStore', () => ({ useReadingMarksStore: { getState: () => ({ applyRelink: mocks.apply }) } }))
import { LegacyMarkMigrationEntry } from '@/components/legacy/LegacyMarkMigrationEntry'

const mark = { id: 'm1', anchor: { startOffset: 5 } }
const candidate = { canonicalPath: 'C:/fixture.md', displayPath: 'C:/fixture.md', content: 'fixture', contentHash: 'hash' }

describe('legacy mark migration entry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.open.mockResolvedValue('C:/fixture.md')
    mocks.inspect.mockResolvedValue([candidate, 'identity'])
    mocks.commit.mockResolvedValue(1)
    mocks.load.mockResolvedValue([mark])
    mocks.prepare.mockReturnValue([{ status: 'migrate', anchor: { quote: 'fixture' } }])
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'read_relink_snapshot') return JSON.stringify(mark)
      throw new Error(command)
    })
  })
  it('previews without writing and commits only after confirmation', async () => {
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 1 条/)
    expect(mocks.commit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByText('已迁移 1 条批注。')
    expect(mocks.commit).toHaveBeenCalledWith('C:/fixture.md', candidate, 'identity',
      [{ id: 'm1', expectedSnapshot: JSON.stringify(mark), anchor: { quote: 'fixture' } }], [JSON.stringify(mark)])
    await waitFor(() => expect(mocks.apply).toHaveBeenCalled())
  })
  it('cancel does not commit', async () => {
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 1 条/)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(mocks.commit).not.toHaveBeenCalled()
  })
  it('discards the preview when the file or mark changed before commit', async () => {
    mocks.commit.mockRejectedValueOnce(new Error('changed'))
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 1 条/)
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByText('迁移未完成，请重新选择文件并核对。')
    expect(screen.queryByRole('button', { name: '确认迁移' })).not.toBeInTheDocument()
    expect(mocks.apply).not.toHaveBeenCalled()
  })
  it('reports a successful commit even when cache refresh fails', async () => {
    mocks.load.mockResolvedValueOnce([mark]).mockRejectedValueOnce(new Error('refresh'))
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 1 条/)
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByText('已迁移 1 条批注，刷新失败，请重新打开文档。')
  })
  it('does not offer a commit when the stored snapshot cannot be read', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('snapshot unavailable'))
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText('核对失败，请确认文件可读取后重试。')
    expect(screen.queryByRole('button', { name: '确认迁移' })).not.toBeInTheDocument()
    expect(mocks.commit).not.toHaveBeenCalled()
  })
  it('keeps unmatched marks without enabling migration', async () => {
    mocks.prepare.mockReturnValue([{ status: 'unresolved' }])
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/无法确认 1 条/)
    expect(screen.getByRole('button', { name: '确认迁移' })).toBeDisabled()
    expect(screen.getByText(/旧位置或上下文无法可靠核对/)).toBeInTheDocument()
  })
  it('does not submit again when the next preview is already migrated', async () => {
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 1 条/)
    fireEvent.click(screen.getByRole('button', { name: '确认迁移' }))
    await screen.findByText('已迁移 1 条批注。')
    mocks.prepare.mockReturnValue([{ status: 'unchanged' }])
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/无需迁移 1 条/)
    expect(screen.getByRole('button', { name: '确认迁移' })).toBeDisabled()
    expect(mocks.commit).toHaveBeenCalledTimes(1)
  })
  it('does not preview or write when file selection is cancelled', async () => {
    mocks.open.mockResolvedValueOnce(null)
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(1))
    expect(mocks.inspect).not.toHaveBeenCalled()
    expect(mocks.commit).not.toHaveBeenCalled()
  })
  it('reports an empty document mark set without submitting', async () => {
    mocks.load.mockResolvedValueOnce([])
    mocks.prepare.mockReturnValueOnce([])
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/可迁移 0 条，无需迁移 0 条，无法确认 0 条/)
    expect(screen.getByRole('button', { name: '确认迁移' })).toBeDisabled()
    expect(mocks.commit).not.toHaveBeenCalled()
  })
  it('limits concurrent snapshot reads for a file with many marks', async () => {
    const marks = Array.from({ length: 101 }, (_, index) => ({ id: `m${index}`, anchor: { startOffset: index } }))
    mocks.load.mockResolvedValueOnce(marks)
    mocks.prepare.mockReturnValueOnce(marks.map(() => ({ status: 'unchanged' })))
    let active = 0
    let maximum = 0
    mocks.invoke.mockImplementation(async (_command: string, args: { id: string }) => {
      active += 1
      maximum = Math.max(maximum, active)
      await Promise.resolve()
      active -= 1
      return JSON.stringify(marks.find((entry) => entry.id === args.id))
    })
    render(<LegacyMarkMigrationEntry />)
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await screen.findByText(/无需迁移 101 条/)
    expect(maximum).toBe(100)
    expect(mocks.invoke).toHaveBeenCalledTimes(101)
  })
})
