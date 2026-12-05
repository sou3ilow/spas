import { bedrockModel, defaultBedrockEndpoint, parseRecognition, recognitionPrompt } from './recognition.mjs';

export const providers = {
  bedrock: { model: bedrockModel, credential: 'Bedrock APIトークン' },
  claude: { model: 'claude-sonnet-5-5', credential: 'Claude APIキー' },
};

export function bedrockEndpoint(value = '') {
  const endpoint = (value.trim() || defaultBedrockEndpoint).replace(/\/$/, '');
  if (!/^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/.test(endpoint)) {
    throw Error('Bedrock Runtime のHTTPSエンドポイントを指定してください');
  }
  return endpoint;
}

export async function recognizeImages(provider, { endpoint, token }, images) {
  if (!Object.hasOwn(providers, provider) || !token) throw Error('AI接続を設定してください');
  const request = { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(180000) };
  if (provider === 'bedrock') {
    const response = await fetch(bedrockEndpoint(endpoint) + '/model/' + encodeURIComponent(bedrockModel) + '/converse', {
      ...request,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system: [{ text: recognitionPrompt }],
        messages: [{ role: 'user', content: images.flatMap(({ side, data }) => [
          { text: side + '面' }, { image: { format: 'jpeg', source: { bytes: data } } },
        ]) }],
        inferenceConfig: { maxTokens: 2000, temperature: 0 },
      }),
    });
    if (!response.ok) throw Error('Bedrock HTTP ' + response.status);
    const reply = await response.json();
    const text = reply.output?.message?.content?.map(part => part.text || '').join('') || '';
    return { fields: parseRecognition(text), engine: bedrockModel };
  }

  const model = providers.claude.model;
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    ...request,
    headers: {
      'Content-Type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model, max_tokens: 4096, system: recognitionPrompt,
      messages: [{ role: 'user', content: images.flatMap(({ side, data }) => [
        { type: 'text', text: side + '面' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
      ]) }],
    }),
  });
  if (!response.ok) throw Error('Claude API HTTP ' + response.status);
  const reply = await response.json();
  const text = reply.content?.filter(part => part.type === 'text').map(part => part.text).join('') || '';
  return { fields: parseRecognition(text), engine: model };
}
