import { createTRPCProxyClient } from '@trpc/client'
import type { VaultRouter } from '@vault/server'
import { createVaultLinks } from '../src/keys/vaultTrpcClient'

/** A response with a JSON body, as both the server and a gateway in front of it send */
export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** An error response in API Gateway's form, which the tRPC client can't read as one of the server's */
export function gatewayResponse(status: number, message: string): Response {
  return jsonResponse(status, { message })
}

/** A vault client that sends requests through the app's links, getting its responses from `customFetch` */
export function createLinkedClient(customFetch: typeof fetch) {
  return createTRPCProxyClient<VaultRouter>({
    links: createVaultLinks({ url: 'http://vault.test/trpc', customFetch }),
  })
}

/** The error a vault request fails with when `customFetch` answers it */
export async function requestError(customFetch: typeof fetch): Promise<unknown> {
  try {
    await createLinkedClient(customFetch).accounts.raiseDataVersion.mutate({ account: 'acct' })
  } catch (error) {
    return error
  }
  throw new Error('The request succeeded')
}
