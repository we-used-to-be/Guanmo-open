import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import postcss from 'postcss'
import { addWebCsp } from './scripts/webCsp'

export default defineConfig(({ mode, command }) => ({
  base: './',
  define: {
    __GUANMO_DEBUG_BRIDGE_RELEASE_TEST__: JSON.stringify(
      command === 'build'
      && mode === 'desktop-debug-bridge'
      && process.env.VITE_GUANMO_DEBUG_BRIDGE === '1'
      && Boolean(process.env.VITE_GUANMO_DEBUG_BRIDGE_SESSION_ID),
    ),
  },
  plugins: [
    react(),
    {
      name: 'guanmo-web-desktop-settings-css',
      enforce: 'pre',
      transform(code, id) {
        if (mode !== 'web' || !id.replaceAll('\\', '/').endsWith('/src/styles/global.css')) return
        const root = postcss.parse(code)
        const desktopOnly = /\.(?:gm-mode-prewarm(?:[\w-]*)?|gm-usage-[\w-]+|gm-reading-mark-[\w-]+|gm-memory-[\w-]+|gm-animal-table|gm-legacy-[\w-]+|gm-kb-[\w-]+|gm-release-modal-[\w-]+|gm-ai-sprite-preview-[\w-]+|gm-settings-shortcut-row|gm-settings-tab-text|gm-settings-key-(?:combo|plus)|gm-default-mode-segmented(?:__item)?|gm-ai-chat-icon|gm-custom-cursor-[\w-]+)(?![\w-])/
        root.walkRules((rule) => {
          if (rule.selectors.every((selector) => desktopOnly.test(selector))) rule.remove()
        })
        // The desktop cursor bridge is mounted exclusively by App.tsx. Keep
        // its original rule order on desktop; Web uses the shared cursor styles.
        root.walkAtRules('keyframes', (rule) => {
          if (rule.params === 'gmCursorFadeIn' || rule.params === 'gmCursorFadeOut') rule.remove()
        })
        return { code: root.toString(), map: null }
      },
    },
    {
      name: 'guanmo-build-mode',
      config(config) {
        // Web shims replace these desktop modules; Tailwind must not scan them.
        process.env.GUANMO_TAILWIND_EXCLUDES = JSON.stringify(mode === 'web'
          ? [
              ...Object.keys(config.resolve?.alias ?? {}).filter((alias) => alias.startsWith('@/'))
                .map((alias) => `!./src/${alias.slice(2)}.{ts,tsx}`),
              '!./src/features/annualReport/**',
              '!./src/features/settings/SettingsPage.tsx',
              '!./src/features/settings/UsageActivity.tsx',
              '!./src/features/settings/UsageReceiptDialog.tsx',
              '!./src/features/settings/usageReceipt.ts',
              '!./src/features/settings/StatusDisplaySettings.tsx',
              '!./src/features/settings/MemoryExtractionStatus.tsx',
              '!./src/features/settings/MemoryExtractionSimulator.tsx',
              '!./src/features/settings/KnowledgeBaseManager.tsx',
              '!./src/features/settings/DiagnosticsSettings.tsx',
              '!./src/features/settings/DesktopApiKeyControl.tsx',
              '!./src/features/settings/AdvancedTimeoutSettings.tsx',
              // DailyReviewDialog is shared with Web. Only the artifact center is desktop-only.
              '!./src/components/reading-artifacts/Artifact*.tsx',
              '!./src/components/update/**',
              '!./src/components/legacy/**',
              '!./src/components/layout/TitleBar.tsx',
              '!./src/App.tsx',
              '!./src/main.tsx',
            ]
          : [])
      },
      transformIndexHtml: {
        order: 'pre',
        handler(html) {
          return html
            .replace('<head>', `<head>\n    <meta name="guanmo-build-mode" content="${mode}" />`)
            .replace('/src/main.tsx', mode === 'web' ? '/src/webMain.tsx' : '/src/main.tsx')
        },
      },
    },
    {
      name: 'guanmo-web-csp',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          return mode === 'web' ? addWebCsp(html, command === 'serve') : html
        },
      },
    },
  ],
  resolve: {
    alias: {
      '@/services/externalHttp': path.resolve(__dirname, mode === 'web' ? './src/web/externalHttp.ts' : './src/services/externalHttp.ts'),
      '@/services/rag/indexer': path.resolve(__dirname, mode === 'web' ? './src/web/ragIndexer.ts' : './src/services/rag/indexer.ts'),
      '@/services/workspaceIndex': path.resolve(__dirname, mode === 'web' ? './src/web/workspaceIndex.ts' : './src/services/workspaceIndex.ts'),
      ...(mode === 'web' ? {
        '@tauri-apps/api/core': path.resolve(__dirname, './src/web/tauriCoreShim.ts'),
        '@tauri-apps/api/window': path.resolve(__dirname, './src/web/tauriWindowShim.ts'),
        '@tauri-apps/api/webviewWindow': path.resolve(__dirname, './src/web/tauriWindowShim.ts'),
        '@tauri-apps/api/event': path.resolve(__dirname, './src/web/tauriEventShim.ts'),
        '@tauri-apps/api/path': path.resolve(__dirname, './src/web/tauriPathShim.ts'),
        '@tauri-apps/api/app': path.resolve(__dirname, './src/web/tauriAppShim.ts'),
        '@tauri-apps/plugin-dialog': path.resolve(__dirname, './src/web/tauriDialogShim.ts'),
        '@tauri-apps/plugin-shell': path.resolve(__dirname, './src/web/tauriShellShim.ts'),
        '@tauri-apps/plugin-sql': path.resolve(__dirname, './src/web/tauriSqlShim.ts'),
        '@/services/database/persistence': path.resolve(__dirname, './src/web/databasePersistence.ts'),
        '@/services/database/db': path.resolve(__dirname, './src/web/databaseDb.ts'),
        '@/services/agent/conversationCommands': path.resolve(__dirname, './src/web/conversationCommands.ts'),
        '@/services/agent/artifactCommands': path.resolve(__dirname, './src/web/artifactCommands.ts'),
        '@/services/readingReminders': path.resolve(__dirname, './src/web/readingReminders.ts'),
        '@/stores/readingArtifactsStore': path.resolve(__dirname, './src/web/readingArtifactsStore.ts'),
        '@/components/reading-artifacts/ReadingArtifactCenter': path.resolve(__dirname, './src/web/ReadingArtifactCenter.tsx'),
        '@/services/settings/settingsCommands': path.resolve(__dirname, './src/web/settingsCommands.ts'),
        '@/services/rag/pipeline': path.resolve(__dirname, './src/web/ragPipeline.ts'),
        '@/services/rag/knowledgeBase': path.resolve(__dirname, './src/web/knowledgeBase.ts'),
        '@/services/dataBackup': path.resolve(__dirname, './src/web/dataBackup.ts'),
        '@/services/secureStorage': path.resolve(__dirname, './src/web/secureStorage.ts'),
        '@/services/updateService': path.resolve(__dirname, './src/web/updateService.ts'),
        '@/services/updateNotifications': path.resolve(__dirname, './src/web/updateNotifications.ts'),
        '@/features/settings/UsageActivity': path.resolve(__dirname, './src/web/usageActivity.tsx'),
        '@/features/settings/KnowledgeBaseManager': path.resolve(__dirname, './src/web/knowledgeBaseManager.tsx'),
        '@/components/legacy/LegacyMigrationEntry': path.resolve(__dirname, './src/web/legacyMigrationEntry.tsx'),
      } : {}),
      '@': path.resolve(__dirname, './src'),
      '@settings-entry': path.resolve(__dirname, mode === 'web' ? './src/web/WebSettingsPage.tsx' : './src/features/settings/SettingsPage.tsx'),
      '@app-entry': path.resolve(__dirname, mode === 'web' ? './src/WebApp.tsx' : './src/App.tsx'),
      'animal-island-ui': path.resolve(__dirname, './src/vendor/animal-island-ui/index.ts'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
    fs: {
      allow: ['..'],
    },
  },
  build: {
    outDir: mode === 'desktop-debug-bridge' ? 'dist-debug-bridge' : 'dist',
    assetsInlineLimit: mode === 'web' ? (filePath) => /\.(?:woff2?|ttf)$/i.test(filePath) ? false : undefined : 4096,
    rollupOptions: {
      output: {
        manualChunks: mode === 'web'
          ? undefined
          : {
              'react-core': [
                'react',
                'react-dom',
              ],
            },
      },
    },
  },
}))
