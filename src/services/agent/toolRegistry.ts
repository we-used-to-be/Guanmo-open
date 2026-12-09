import { CHAT_CATALOG, isChatTool } from './chatCatalog'
import type { ChatTool } from '@/services/ai/types'
import type { RegisteredToolDefinition, ToolDefinition } from './types'

const tools = new Map<string, RegisteredToolDefinition>()

// Descriptions are immutable. Scope, user text and device state belong to turn messages.
function withUsageGuidance(tool: ToolDefinition): string { return tool.description }

export function registerTool(tool: ToolDefinition) {
  if (tools.has(tool.name)) {
    console.warn(`Tool "${tool.name}" already registered, overwriting`)
  }
  tools.set(tool.name, {
    ...tool,
    effect: tool.effect ?? 'read',
    capability: tool.capability ?? 'read',
    confirmationPolicy: tool.confirmationPolicy ?? 'never',
    reversibleDescription: tool.reversibleDescription ?? '不产生可撤销副作用',
  })
}

export function getTool(name: string): RegisteredToolDefinition | undefined {
  return tools.get(name)
}

export function getAllTools(): RegisteredToolDefinition[] {
  return Array.from(tools.values())
}

export function getToolDescriptions(names?: readonly string[]): string {
  const selectedTools = (names || CHAT_CATALOG).filter(isChatTool).map((name) => tools.get(name)).filter((tool): tool is RegisteredToolDefinition => Boolean(tool))

  return selectedTools
    .map((t) => {
      const paramLines = t.parameters
        .map((p) => `  - ${p.name} (${p.type}${p.required ? ', required' : ''}): ${p.description}`)
        .join('\n')
      const description = withUsageGuidance(t)
      if (paramLines) {
        return `### ${t.name}\n${description}\n参数:\n${paramLines}`
      }
      return `### ${t.name}\n${description}`
    })
    .join('\n\n')
}

export function getToolsForLLM(names?: readonly string[]): ChatTool[] {
  const selectedTools = (names || CHAT_CATALOG).filter(isChatTool).map((name) => tools.get(name)).filter((tool): tool is RegisteredToolDefinition => Boolean(tool))

  return selectedTools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: withUsageGuidance(tool),
      parameters: {
        type: 'object' as const,
        properties: Object.fromEntries(
          tool.parameters.map((p) => [
            p.name,
            {
              type: p.type,
              description: p.description,
            },
          ])
        ),
        required: tool.parameters.filter((p) => p.required).map((p) => p.name),
      },
    },
  }))
}
