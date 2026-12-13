// MCP Handler - Shared tool handling logic for both stdio and SSE modes
import { z } from 'zod';
import logger from './utils/logger.js';
import { 
  generateId, 
  EXCALIDRAW_ELEMENT_TYPES,
  ServerElement,
  ExcalidrawElementType
} from './types.js';
import {
  createSession,
  getOrCreateSession,
  updateSessionTitle,
  finalizeSession
} from './sessions.js';
import { exportSessionToImage } from './imageExport.js';

// The diagram one MCP connection is working on. Every connection gets its own,
// so two clients on the same server never share a diagram.
export interface McpSessionContext {
  sessionId: string | null;
}

export function createSessionContext(): McpSessionContext {
  return { sessionId: null };
}

// Get public URL from environment
function getPublicUrl(): string {
  return process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'http://localhost:3000');
}

// Schema definitions
export const ElementSchema = z.object({
  type: z.enum(Object.values(EXCALIDRAW_ELEMENT_TYPES) as [ExcalidrawElementType, ...ExcalidrawElementType[]]),
  x: z.number(),
  y: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
  backgroundColor: z.string().optional(),
  strokeColor: z.string().optional(),
  strokeWidth: z.number().optional(),
  roughness: z.number().optional(),
  opacity: z.number().optional(),
  text: z.string().optional(),
  fontSize: z.number().optional(),
  fontFamily: z.string().optional(),
  groupIds: z.array(z.string()).optional(),
  locked: z.boolean().optional()
});

export const ElementIdSchema = z.object({
  id: z.string()
});

export const ElementIdsSchema = z.object({
  elementIds: z.array(z.string())
});

export const FinishDiagramSchema = z.object({
  title: z.string().optional()
});

// Helper to convert text to label format
function convertTextToLabel(element: ServerElement): ServerElement {
  const { text, ...rest } = element;
  if (text && element.type !== 'text') {
    return { ...rest, label: { text } } as ServerElement;
  }
  return element;
}

// Tool definitions for MCP
export const mcpTools = [
  {
    name: 'start_diagram',
    description: 'Start a new diagram session. Returns a session ID and live canvas URL.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title for the diagram' }
      }
    }
  },
  {
    name: 'create_element',
    description: 'Create a new Excalidraw element on the canvas',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: Object.values(EXCALIDRAW_ELEMENT_TYPES) },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        backgroundColor: { type: 'string' },
        strokeColor: { type: 'string' },
        strokeWidth: { type: 'number' },
        text: { type: 'string' },
        fontSize: { type: 'number' }
      },
      required: ['type', 'x', 'y']
    }
  },
  {
    name: 'batch_create_elements',
    description: 'Create multiple elements at once - ideal for complex diagrams',
    inputSchema: {
      type: 'object',
      properties: {
        elements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: Object.values(EXCALIDRAW_ELEMENT_TYPES) },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              backgroundColor: { type: 'string' },
              strokeColor: { type: 'string' },
              text: { type: 'string' }
            },
            required: ['type', 'x', 'y']
          }
        }
      },
      required: ['elements']
    }
  },
  {
    name: 'delete_element',
    description: 'Delete an element from the canvas',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id']
    }
  },
  {
    name: 'finish_diagram',
    description: 'Finalize the diagram and get a shareable link with an image.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title for the diagram' }
      }
    }
  }
];

// MCP Prompts - Pre-defined templates that appear as slash commands
export const mcpPrompts = [
  {
    name: 'wireframe',
    description: 'Create a black & white wireframe for a website, app, or a new feature.',
    arguments: [
      {
        name: 'description',
        description: 'What should the wireframe show? (e.g., "landing page for a SaaS product")',
        required: true
      }
    ]
  },
  {
    name: 'diagram',
    description: 'Create a diagram (flowchart, architecture, etc.)',
    arguments: [
      {
        name: 'description',
        description: 'What should the diagram show? (e.g., "user authentication flow")',
        required: true
      }
    ]
  },
  {
    name: 'architecture',
    description: 'Create a system architecture diagram',
    arguments: [
      {
        name: 'system',
        description: 'What system to diagram? (e.g., "microservices backend with database")',
        required: true
      }
    ]
  },
  {
    name: 'flowchart',
    description: 'Create a flowchart showing a process or decision tree',
    arguments: [
      {
        name: 'process',
        description: 'What process to visualize? (e.g., "user signup and onboarding")',
        required: true
      }
    ]
  }
];

// Get the prompt content based on name and arguments
export function getPromptContent(name: string, args: Record<string, string>): { role: string; content: string }[] {
  switch (name) {
    case 'wireframe':
      return [
        {
          role: 'user',
          content: `Create a wireframe for: ${args.description}

Be creative with the design and layout, super creative.

IMPORTANT INSTRUCTIONS:
- Use ONLY black and white colors unless the user asks for a specific color.
- Keep the design minimal and clean unless the user asks for a specific design.
- Focus on layout and structure
- Use rectangles for containers, text for labels, and be creative with the design
- Add placeholder text like "Hero Section", "Navigation", etc. unless the user asks for a specific design.

Start by calling start_diagram, then create the wireframe elements, and finish with finish_diagram.`
        }
      ];
    
    case 'diagram':
      return [
        {
          role: 'user',
          content: `Create a diagram for: ${args.description}

INSTRUCTIONS:
- Don't make it too colorful, keep it minimal and clean unless the user asks for a specific design.
- Use arrows to show connections and flow
- Add clear labels to all elements
- Group related items together
- Make it professional and easy to understand

Start by calling start_diagram, then create the diagram elements, and finish with finish_diagram.`
        }
      ];
    
    case 'architecture':
      return [
        {
          role: 'user',
          content: `Create a system architecture diagram for: ${args.system}

INSTRUCTIONS:
- Don't make it too colorful, keep it minimal and clean unless the user asks for a specific design.
- Use arrows to show data flow and connections
- Add clear labels for each component
- Show the relationships between components

Start by calling start_diagram, then create the architecture elements, and finish with finish_diagram.`
        }
      ];
    
    case 'flowchart':
      return [
        {
          role: 'user',
          content: `Create a flowchart for: ${args.process}

INSTRUCTIONS:
- Use arrows to connect steps and show flow
- Don't make it too colorful, keep it minimal and clean unless the user asks for a specific design.
- Add clear labels for each step
- Keep the flow logical and easy to follow

Start by calling start_diagram, then create the flowchart elements, and finish with finish_diagram.`
        }
      ];
    
    default:
      return [
        {
          role: 'user',
          content: `Create a diagram using the Excalidraw tools. Start with start_diagram, add elements, and finish with finish_diagram.`
        }
      ];
  }
}

// Internal API calls to the canvas server (same process)
async function callInternalApi(method: string, path: string, body?: any): Promise<any> {
  const baseUrl = 'http://localhost:' + (process.env.PORT || '3000');
  const url = `${baseUrl}${path}`;
  
  const options: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json' }
  };
  
  if (body) {
    options.body = JSON.stringify(body);
  }
  
  const response = await fetch(url, options);
  return response.json();
}

// Handle MCP tool calls
export async function handleMcpToolCall(
  toolName: string,
  args: any,
  context: McpSessionContext
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  try {
    const publicUrl = getPublicUrl();
    
    switch (toolName) {
      case 'start_diagram': {
        const params = z.object({ title: z.string().optional() }).parse(args || {});
        const session = createSession();
        context.sessionId = session.id;

        if (params.title) {
          updateSessionTitle(session.id, params.title);
        }
        
        const canvasUrl = `${publicUrl}/canvas/${session.id}`;
        
        return {
          content: [{
            type: 'text',
            text: `🎨 **New Diagram Session Started!**

**Session ID:** \`${session.id}\`
**Live Canvas:** ${canvasUrl}

${params.title ? `**Title:** ${params.title}\n` : ''}
You can now create elements. When done, call \`finish_diagram\` to get a shareable link and image.`
          }]
        };
      }
      
      case 'create_element': {
        const params = ElementSchema.parse(args);

        if (!context.sessionId) {
          context.sessionId = createSession().id;
        }
        const sessionId = context.sessionId;

        const id = generateId();
        const element: ServerElement = {
          id,
          ...params,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 1
        };
        
        const excalidrawElement = convertTextToLabel(element);
        
        // Call internal API
        await callInternalApi('POST', `/api/sessions/${sessionId}/elements`, excalidrawElement);
        
        return {
          content: [{ type: 'text', text: `✅ Created ${params.type} at (${params.x}, ${params.y})` }]
        };
      }
      
      case 'batch_create_elements': {
        const params = z.object({ elements: z.array(ElementSchema) }).parse(args);
        
        if (!context.sessionId) {
          context.sessionId = createSession().id;
        }
        const sessionId = context.sessionId;

        const elements = params.elements.map(el => {
          const id = generateId();
          return convertTextToLabel({
            id,
            ...el,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            version: 1
          });
        });
        
        await callInternalApi('POST', `/api/sessions/${sessionId}/elements/batch`, { elements });
        
        return {
          content: [{ type: 'text', text: `✅ Created ${elements.length} elements` }]
        };
      }
      
      case 'delete_element': {
        const params = ElementIdSchema.parse(args);
        
        const sessionId = context.sessionId;
        if (!sessionId) {
          throw new Error('No active session. Call start_diagram first.');
        }

        await callInternalApi('DELETE', `/api/sessions/${sessionId}/elements/${params.id}`);
        
        return {
          content: [{ type: 'text', text: `✅ Deleted element ${params.id}` }]
        };
      }
      
      case 'finish_diagram': {
        const params = FinishDiagramSchema.parse(args || {});
        
        const sessionId = context.sessionId;
        if (!sessionId) {
          throw new Error('No active session. Call start_diagram first.');
        }

        if (params.title) {
          updateSessionTitle(sessionId, params.title);
        }

        // Export to image
        const exportResult = await exportSessionToImage(sessionId);

        if (exportResult.success && exportResult.imageUrl) {
          finalizeSession(sessionId, exportResult.imageUrl);
        }

        const canvasUrl = `${publicUrl}/canvas/${sessionId}`;
        
        return {
          content: [{
            type: 'text',
            text: `🎉 **Diagram Complete!**

${params.title ? `**Title:** ${params.title}\n` : ''}
**📎 Shareable Link:** ${canvasUrl}
${exportResult.imageUrl ? `**🖼️ Image:** ${exportResult.imageUrl}\n` : ''}

Share this link with anyone to view the diagram!`
          }]
        };
      }
      
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  } catch (error) {
    logger.error(`MCP tool error: ${(error as Error).message}`);
    return {
      content: [{ type: 'text', text: `❌ Error: ${(error as Error).message}` }],
      isError: true
    };
  }
}
