{{#if (eq modelProvider "Bedrock")}}
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';

const bedrock = createAmazonBedrock({
  region: process.env.AWS_REGION ?? 'us-east-1',
  credentialProvider: fromNodeProviderChain(),
});

export async function loadModel() {
  return bedrock(process.env.BEDROCK_MODEL_ID ?? {{jsStr modelId}});
}
{{/if}}
{{#if (eq modelProvider "Anthropic")}}
import { createAnthropic } from '@ai-sdk/anthropic';
import { getApiKey } from './apiKey.js';

export async function loadModel() {
  const anthropic = createAnthropic({ apiKey: await getApiKey() });
  return anthropic({{jsStr modelId}});
}
{{/if}}
{{#if (or (eq modelProvider "OpenAI") (eq modelProvider "OpenAICompatible"))}}
import { createOpenAI } from '@ai-sdk/openai';
import { getApiKey } from './apiKey.js';

export async function loadModel() {
  const openai = createOpenAI({
    apiKey: await getApiKey(),
{{#if apiBase}}
    // An OpenAI-compatible endpoint instead of api.openai.com.
    baseURL: {{jsStr apiBase}},
{{/if}}
  });
{{#if apiBase}}
  return openai.chat({{jsStr modelId}});
{{else}}
  return openai({{jsStr modelId}});
{{/if}}
}
{{/if}}
{{#if (eq modelProvider "Gemini")}}
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { getApiKey } from './apiKey.js';

export async function loadModel() {
  const google = createGoogleGenerativeAI({ apiKey: await getApiKey() });
  return google({{jsStr modelId}});
}
{{/if}}
