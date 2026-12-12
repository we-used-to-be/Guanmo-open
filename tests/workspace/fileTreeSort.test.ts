import { describe, expect, it } from 'vitest'
import { buildFileTree } from '@/services/fileTree'

describe('workspace file tree sorting', () => {
  it('sorts numbers naturally while keeping directories first', () => {
    const entries = [
      { name: '1.8.10.md', path: '/1.8.10.md', isDirectory: false },
      { name: 'folder10', path: '/folder10', isDirectory: true },
      { name: '1.8.2.md', path: '/1.8.2.md', isDirectory: false },
      { name: 'folder2', path: '/folder2', isDirectory: true },
      { name: '1.8.1.md', path: '/1.8.1.md', isDirectory: false },
    ]

    expect(buildFileTree(entries).map((node) => node.name)).toEqual([
      'folder2', 'folder10', '1.8.1.md', '1.8.2.md', '1.8.10.md',
    ])
  })
})
