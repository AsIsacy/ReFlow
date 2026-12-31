import { safeEmphasizeWordInText } from './index'
import {
  DEFAULT_OPENAI_API_PROXY,
  DEFAULT_SETTINGS,
  getOpenAIApiKey,
  getOpenAIApiProxy,
  isValidOpenAIApiProxy,
  settings
} from './settings'

async function getHeaders() {
  const apiKey = await getOpenAIApiKey()
  if (!apiKey) {
    throw new Error('Missing OpenAI API key. Please set your API key in the extension settings.')
  }
  return new Headers({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' })
}

export async function explainWord(word: string, context: string, model: string) {
  const promptTemplate = settings().openai.prompt ?? DEFAULT_SETTINGS.openai.prompt
  const prompt = promptTemplate.replace('${word}', word).replace('${context}', context)

  // replace old model with new ones
  // https://platform.openai.com/docs/guides/text-generation
  if (model === 'text-davinci-003' || model === 'gpt-3.5-turbo-instruct') {
    model = 'gpt-3.5-turbo'
  }

  try {
    const headers = await getHeaders()
    const url = (await getOpenAIApiProxy()) || DEFAULT_OPENAI_API_PROXY
    if (!isValidOpenAIApiProxy(url)) {
      throw new Error('Invalid OpenAI API proxy URL. Only HTTPS or localhost endpoints are allowed.')
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model || DEFAULT_SETTINGS.openai.model,
        messages: [
          {
            role: 'user',
            content: prompt
          }
        ]
      })
    })

    const json = await res.json()
    if (res.status === 401) {
      throw new Error('Invalid OpenAI API key. Please check your API key in the extension settings.')
    } else if (res.status !== 200) {
      throw json.error
    }
    const text = json.choices[0].message.content ?? ''
    return safeEmphasizeWordInText(text.replace('\n\n', '\n').replaceAll('. ', '. \n\n'), word)
  } catch (e: any) {
    return e.message
  }
}
