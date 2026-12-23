import { ZxcvbnFactory } from '@zxcvbn-ts/core'

let estimator: ZxcvbnFactory | undefined

/**
 * The password strength estimator. Its dictionaries are several MB, so they're only loaded when first
 * needed, and the service worker doesn't precache them. So this rejects when they can't be fetched:
 * offline, or once a deploy has removed this build's files from the server.
 */
export async function getPasswordEstimator(): Promise<ZxcvbnFactory> {
  if (!estimator) {
    const { dictionary: commonDictionary, adjacencyGraphs } = await import('@zxcvbn-ts/language-common')
    const { dictionary: enDictionary, translations } = await import('@zxcvbn-ts/language-en')
    estimator ??= new ZxcvbnFactory({
      dictionary: {
        ...commonDictionary,
        ...enDictionary,
      },
      graphs: adjacencyGraphs,
      translations,
    })
  }
  return estimator
}
