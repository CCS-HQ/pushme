export interface LlmClient {
  readonly provider: 'openai' | 'anthropic' | 'gemini';
  readonly model: string;
  completeJson<T = unknown>(systemPrompt: string, userPrompt: string): Promise<T>;
}

function extractJsonBlock(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function createAutoLlmClient(): LlmClient | null {
  const pushmeKey = process.env.PUSHME_LLM_API_KEY?.trim();
  const openAiKey = process.env.OPENAI_API_KEY?.trim();
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();

  if (pushmeKey || openAiKey) {
    const apiKey = (pushmeKey || openAiKey)!;
    const baseUrl = (process.env.PUSHME_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = process.env.PUSHME_LLM_MODEL || 'gpt-4o-mini';

    return {
      provider: 'openai',
      model,
      async completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0.1,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          throw new Error(`LLM OpenAI HTTP ${res.status}: ${await res.text()}`);
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content ?? '{}';
        return JSON.parse(extractJsonBlock(content)) as T;
      },
    };
  }

  if (anthropicKey) {
    const model = process.env.PUSHME_LLM_MODEL || 'claude-3-5-haiku-latest';
    return {
      provider: 'anthropic',
      model,
      async completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': anthropicKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: 1024,
            temperature: 0.1,
            system: `${systemPrompt}\nAlways respond with valid JSON only.`,
            messages: [{ role: 'user', content: userPrompt }],
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          throw new Error(`LLM Anthropic HTTP ${res.status}: ${await res.text()}`);
        }
        const data = (await res.json()) as {
          content?: Array<{ type: string; text?: string }>;
        };
        const text = data.content?.find((c) => c.type === 'text')?.text ?? '{}';
        return JSON.parse(extractJsonBlock(text)) as T;
      },
    };
  }

  if (geminiKey) {
    const model = process.env.PUSHME_LLM_MODEL || 'gemini-2.5-flash';
    return {
      provider: 'gemini',
      model,
      async completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model
        )}:generateContent?key=${encodeURIComponent(geminiKey)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          throw new Error(`LLM Gemini HTTP ${res.status}: ${await res.text()}`);
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
        return JSON.parse(extractJsonBlock(text)) as T;
      },
    };
  }

  return null;
}
