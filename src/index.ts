#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';

import { loadConfigFromEnv, getProviderConfig, getAvailableProviders } from './config.js';
import { saveImages, resolveOutputDir } from './image-save.js';
import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  sendRequest,
  decodeBase64,
  downloadImage,
  inferMimeType,
} from './providers/base.js';
import type {
  ChatMessage,
  HttpRequest,
  ImageGenerateInput,
  ImageGenerateResult,
  ImagePayload,
  MessagePart,
  NormalizedInput,
} from './types.js';

// 加载配置
const config = loadConfigFromEnv();

// 创建 MCP 服务器
const server = new Server(
  { name: 'image-create-mcp', version: '1.0.3' },
  { capabilities: { tools: {} } }
);

// 注册工具列表
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const providers = getAvailableProviders(config);
  return {
    tools: [
      {
        name: 'generate_image',
        description: `通过 AI 生成图片并保存。可用配置组: ${providers.length > 0 ? providers.join(', ') : '(未配置)'}`,
        inputSchema: {
          type: 'object',
          required: ['provider'],
          properties: {
            provider: {
              type: 'string',
              description: `配置组名称: ${providers.join(' / ') || '未配置任何 Provider'}`,
            },
            model: {
              type: 'string',
              description: '模型名称（可选，覆盖环境变量配置）',
            },
            prompt: {
              type: 'string',
              description: '图片生成提示词',
            },
            messages: {
              type: 'array',
              description: '对话消息列表',
              items: {
                type: 'object',
                required: ['role', 'content'],
                properties: {
                  role: { type: 'string', enum: ['system', 'user', 'assistant'] },
                  content: {
                    oneOf: [
                      { type: 'string' },
                      {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['type'],
                          properties: {
                            type: { type: 'string', enum: ['text', 'image_url', 'image'] },
                            text: { type: 'string' },
                            image_url: {
                              type: 'object',
                              properties: {
                                url: { type: 'string' },
                              },
                            },
                            inline_data: {
                              type: 'object',
                              properties: {
                                mime_type: { type: 'string' },
                                data: { type: 'string' },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
            images: {
              type: 'array',
              description: '上传图片路径列表（支持多图）',
              items: {
                type: 'string',
                description: '本地图片路径或 data URL',
              },
            },
            size: {
              type: 'string',
              description: '图片分辨率（适用于图像生成API）：1024x1024（方图）/ 1024x1536（竖图）/ 1536x1024（横图）/ auto',
              enum: ['1024x1024', '1024x1536', '1536x1024', 'auto'],
            },
            inpaint: {
              type: 'boolean',
              description: '是否启用局部重绘（图片编辑）模式。为 true 时需同时提供 images（源图）和 prompt（编辑描述），图像API端点将自动切换至 /images/edits',
            },
            quality: {
              type: 'string',
              description: '图片质量（适用于图像生成API）：low（快速/低价）/ medium / high（高质量/较贵）',
              enum: ['low', 'medium', 'high'],
            },
            background: {
              type: 'string',
              description: '背景类型（适用于图像生成API）：transparent（透明背景，需 output_format=png）/ opaque（不透明）/ auto',
              enum: ['transparent', 'opaque', 'auto'],
            },
            timeoutMs: {
              type: 'number',
              description: `API 请求超时时间（毫秒），默认 ${DEFAULT_REQUEST_TIMEOUT_MS}`,
              minimum: 1,
            },
            downloadTimeoutMs: {
              type: 'number',
              description: `返回 URL 图片下载超时时间（毫秒），默认 ${DEFAULT_DOWNLOAD_TIMEOUT_MS}`,
              minimum: 1,
            },
            output: {
              type: 'object',
              description: '输出选项',
              properties: {
                dir: { type: 'string', description: '保存目录' },
                filename: { type: 'string', description: '文件名（不含扩展名）' },
                overwrite: { type: 'string', enum: ['error', 'overwrite', 'suffix'] },
              },
            },
          },
        },
      },
    ],
  };
});

// 处理工具调用
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== 'generate_image') {
    throw new Error(`未知工具: ${request.params.name}`);
  }

  try {
    const input = request.params.arguments as unknown as ImageGenerateInput;

    // 验证输入
    if (!input.provider) {
      throw new Error('必须指定 provider');
    }
    const hasMessages = Array.isArray(input.messages) && input.messages.length > 0;
    const hasImages = Array.isArray(input.images) && input.images.length > 0;

    if (!input.prompt && !hasMessages && !hasImages) {
      throw new Error('必须提供 prompt、messages 或 images');
    }

    // 获取 Provider 配置
    const providerConfig = getProviderConfig(config, input.provider);

    // 标准化输入
    const imageParts = await buildImageParts(input.images || []);
    const baseMessages: ChatMessage[] = hasMessages ? [...input.messages!] : [];
    const shouldAppendUserMessage = !hasMessages || hasImages;
    const userContent = shouldAppendUserMessage ? buildUserMessageContent(input.prompt, imageParts) : null;

    if (userContent) {
      baseMessages.push({ role: 'user', content: userContent });
    }

    const derivedPrompt = input.prompt || extractPromptFromMessages(baseMessages);
    if (!derivedPrompt && !hasImages) {
      throw new Error('必须提供 prompt 或 messages 中包含用户文本');
    }

    const normalized: NormalizedInput = {
      provider: input.provider,
      model: input.model || providerConfig.model,
      prompt: derivedPrompt,
      messages: baseMessages,
      output: {
        dir: resolveOutputDir(input.output?.dir || config.defaults.outputDir),
        filename: input.output?.filename || generateFilename(config.defaults.filenamePrefix),
        overwrite: input.output?.overwrite || config.defaults.overwrite,
      },
      size: input.size,
      inpaint: input.inpaint,
      quality: input.quality,
      background: input.background,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, 'timeoutMs', DEFAULT_REQUEST_TIMEOUT_MS),
      downloadTimeoutMs: normalizeTimeoutMs(
        input.downloadTimeoutMs,
        'downloadTimeoutMs',
        DEFAULT_DOWNLOAD_TIMEOUT_MS
      ),
    };

    // 根据 API URL 判断调用模式：图像生成API 或 聊天补全API
    const httpRequest: HttpRequest = buildHttpRequest(
      normalized,
      providerConfig,
      imageParts,
    );

    // 发送请求
    const httpResponse = await sendRequest(httpRequest, normalized.timeoutMs);

    if (httpResponse.status !== 200) {
      const error = httpResponse.body as { error?: { message?: string } };
      throw new Error(`API 错误: ${error.error?.message || httpResponse.status}`);
    }

    // 解析响应
    const images = parseResponse(httpResponse.body);
    if (images.length === 0) {
      // 调试：输出原始响应结构
      console.error('原始响应:', JSON.stringify(httpResponse.body, null, 2).slice(0, 500));
    }

    // 下载 URL 类型的图片
    const resolvedImages = await resolveImages(images, normalized.downloadTimeoutMs);

    // 保存图片
    const savedImages = await saveImages(resolvedImages, normalized.output);

    // 构建结果
    const result: ImageGenerateResult = {
      provider: input.provider,
      model: normalized.model,
      images: savedImages,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
      isError: true,
    };
  }
});

const IMAGE_EXT_PATTERN = /\.(jpg|jpeg|png|gif|webp)$/i;

async function buildImageParts(images: string[]): Promise<MessagePart[]> {
  const parts: MessagePart[] = [];
  for (const imageInput of images) {
    if (!imageInput) {
      throw new Error('images 中包含空的图片路径');
    }
    if (imageInput.startsWith('data:image/')) {
      parts.push({ type: 'image_url', image_url: { url: imageInput } });
      continue;
    }
    if (!existsSync(imageInput)) {
      throw new Error(`图片文件不存在: ${imageInput}`);
    }
    if (!IMAGE_EXT_PATTERN.test(imageInput)) {
      throw new Error(`不支持的图片格式: ${imageInput}`);
    }

    const imageBytes = await readFile(imageInput);
    const base64 = Buffer.from(imageBytes).toString('base64');
    const mimeType = inferMimeType(new Uint8Array(imageBytes));

    parts.push({
      type: 'image_url',
      image_url: { url: `data:${mimeType};base64,${base64}` },
    });
  }
  return parts;
}

function buildUserMessageContent(
  prompt: string | undefined,
  imageParts: MessagePart[]
): string | MessagePart[] | null {
  if (!prompt && imageParts.length === 0) {
    return null;
  }
  if (imageParts.length === 0) {
    return prompt || null;
  }

  const parts: MessagePart[] = [...imageParts];
  if (prompt) {
    parts.push({ type: 'text', text: prompt });
  }
  return parts;
}

// 解析响应中的图片
function parseResponse(body: unknown): ImagePayload[] {
  const images: ImagePayload[] = [];

  // 优先处理 OpenAI images API 格式：{data: [{b64_json?, url?}]}
  const imagesApiResp = body as { data?: Array<{ b64_json?: string; url?: string }> };
  if (Array.isArray(imagesApiResp.data) && imagesApiResp.data.length > 0) {
    for (const item of imagesApiResp.data) {
      if (item.b64_json) {
        const bytes = decodeBase64(item.b64_json);
        images.push({ bytes, mimeType: inferMimeType(bytes), source: 'b64' });
      } else if (item.url) {
        images.push({
          bytes: new Uint8Array(),
          mimeType: 'image/png',
          source: 'url',
          _url: item.url,
        } as ImagePayload & { _url: string });
      }
    }
    if (images.length > 0) return images;
  }

  // 回退到聊天补全格式：{choices: [{message: {content}}]}
  const chatResp = body as {
    choices?: Array<{
      message?: {
        content?: string | Array<{
          type: string;
          text?: string;
          image_url?: { url: string };
          inline_data?: { mime_type: string; data: string };
        }>;
        images?: Array<{
          type?: string;
          image_url?: { url: string };
        }>;
      };
    }>;
  };

  for (const choice of chatResp.choices || []) {
    const message = choice.message;
    const content = message?.content;

    // message.images 字段（gcli 格式）
    if (message?.images && Array.isArray(message.images)) {
      for (const img of message.images) {
        if (img.image_url?.url) {
          const url = img.image_url.url;
          if (url.startsWith('data:')) {
            const m = url.match(/base64,(.+)/);
            if (m) {
              const bytes = decodeBase64(m[1]);
              images.push({ bytes, mimeType: inferMimeType(bytes), source: 'b64' });
            }
          } else {
            images.push({ bytes: new Uint8Array(), mimeType: 'image/png', source: 'url', _url: url } as ImagePayload & { _url: string });
          }
        }
      }
    }

    if (typeof content === 'string') {
      for (const match of content.matchAll(/!\[.*?\]\((data:image\/[^;]+;base64,([^)]+))\)/g)) {
        const bytes = decodeBase64(match[2]);
        images.push({ bytes, mimeType: inferMimeType(bytes), source: 'b64' });
      }
      for (const match of content.matchAll(/!\[.*?\]\((https?:\/\/[^)]+)\)/g)) {
        images.push({ bytes: new Uint8Array(), mimeType: 'image/png', source: 'url', _url: match[1] } as ImagePayload & { _url: string });
      }
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part.type === 'image_url' && part.image_url?.url) {
          const url = part.image_url.url;
          if (url.startsWith('data:')) {
            const m = url.match(/base64,(.+)/);
            if (m) {
              const bytes = decodeBase64(m[1]);
              images.push({ bytes, mimeType: inferMimeType(bytes), source: 'b64' });
            }
          } else {
            images.push({ bytes: new Uint8Array(), mimeType: 'image/png', source: 'url', _url: url } as ImagePayload & { _url: string });
          }
        }
        if (part.type === 'image' && part.inline_data?.data) {
          const bytes = decodeBase64(part.inline_data.data);
          images.push({ bytes, mimeType: part.inline_data.mime_type || inferMimeType(bytes), source: 'b64' });
        }
      }
    }
  }

  if (images.length === 0) {
    throw new Error(`响应中没有图片数据。原始响应: ${JSON.stringify(body, null, 2).slice(0, 500)}`);
  }

  return images;
}

// 下载 URL 类型的图片
async function resolveImages(
  payloads: ImagePayload[],
  downloadTimeoutMs: number
): Promise<ImagePayload[]> {
  return Promise.all(
    payloads.map(async (payload) => {
      const urlPayload = payload as ImagePayload & { _url?: string };
      if (payload.source === 'url' && urlPayload._url) {
        const bytes = await downloadImage(urlPayload._url, downloadTimeoutMs);
        return { bytes, mimeType: inferMimeType(bytes), source: 'url' as const };
      }
      return payload;
    })
  );
}

// 从消息中提取 prompt
function extractPromptFromMessages(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'user') {
      continue;
    }
    if (typeof message.content === 'string') {
      const trimmed = message.content.trim();
      if (trimmed) {
        return trimmed;
      }
      continue;
    }
    if (Array.isArray(message.content)) {
      for (let j = message.content.length - 1; j >= 0; j -= 1) {
        const part = message.content[j];
        if (part.type === 'text' && part.text?.trim()) {
          return part.text.trim();
        }
      }
    }
  }
  return '';
}

// 生成文件名
function generateFilename(prefix: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${prefix}-${timestamp}`;
}

function normalizeTimeoutMs(
  value: number | undefined,
  fieldName: string,
  defaultValue: number
): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`${fieldName} 必须是不小于 1 的毫秒数`);
  }
  return Math.floor(value);
}

// 判断是否为图像生成API端点（非聊天补全）
function isImagesApiUrl(url: string): boolean {
  return /\/images\/(generations|edits)/.test(url);
}

// 构造 HTTP 请求（根据API类型自动选择格式）
function buildHttpRequest(
  normalized: NormalizedInput,
  providerConfig: { apiKey: string; apiUrl: string; model: string },
  imageParts: MessagePart[],
): HttpRequest {
  const useImagesApi = isImagesApiUrl(providerConfig.apiUrl);

  if (useImagesApi) {
    if (normalized.inpaint && imageParts.length > 0) {
      // 局部重绘：切换到 /images/edits 端点，JSON body
      // image 字段为结构化数组：[{type:"input_image", image_url:"data:..."}]
      const editUrl = providerConfig.apiUrl.replace(
        /\/images\/generations(\/.*)?$/,
        '/images/edits'
      );

      const imageArray = imageParts
        .filter((p): p is { type: 'image_url'; image_url: { url: string } } => p.type === 'image_url')
        .map((p) => ({ type: 'input_image', image_url: p.image_url.url }));

      const body: Record<string, unknown> = {
        model: normalized.model,
        prompt: normalized.prompt || '',
        image: imageArray,
        n: 1,
      };
      if (normalized.size) body.size = normalized.size;
      if (normalized.quality) body.quality = normalized.quality;

      return {
        method: 'POST',
        url: editUrl,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${providerConfig.apiKey}`,
        },
        body,
      };
    }

    // 文生图：标准图像生成API JSON格式
    const body: Record<string, unknown> = {
      model: normalized.model,
      prompt: normalized.prompt,
      n: 1,
    };
    if (normalized.size) body.size = normalized.size;
    if (normalized.quality) body.quality = normalized.quality;
    if (normalized.background) body.background = normalized.background;

    return {
      method: 'POST',
      url: providerConfig.apiUrl,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${providerConfig.apiKey}`,
      },
      body,
    };
  }

  // 聊天补全模式：沿用原有格式，size 作为附加参数透传
  const body: Record<string, unknown> = {
    model: normalized.model,
    messages: normalized.messages,
  };
  if (normalized.size) body.size = normalized.size;

  return {
    method: 'POST',
    url: providerConfig.apiUrl,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${providerConfig.apiKey}`,
    },
    body,
  };
}

// 启动服务器
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Image Create MCP Server 已启动');
}

main().catch((error) => {
  console.error('服务器启动失败:', error);
  process.exit(1);
});
