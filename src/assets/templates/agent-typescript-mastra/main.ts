import { BedrockAgentCoreApp } from 'bedrock-agentcore/runtime';
import { Agent } from '@mastra/core/agent';
import { z } from 'zod';
import { loadModel } from './model/load.js';

const SYSTEM_PROMPT = `You are a helpful assistant.`;

const requestSchema = z.object({
  prompt: z.string().default(''),
});

let cachedAgent: Agent | null = null;

async function getOrCreateAgent(): Promise<Agent> {
  if (!cachedAgent) {
    const model = await loadModel();
    cachedAgent = new Agent({
      id: {{jsStr name}},
      name: {{jsStr name}},
      instructions: SYSTEM_PROMPT,
      model,
    });
  }
  return cachedAgent;
}

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    requestSchema,
    async *process(payload) {
      const agent = await getOrCreateAgent();
      const stream = await agent.stream(payload.prompt);

      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'text-delta') {
          yield { data: chunk.payload.text };
        }
      }
    },
  },
});

app.run({ port: parseInt(process.env.PORT ?? '8080') });
