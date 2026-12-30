import { describe, expect, it } from 'vitest'
import { findSecrets } from '../../scripts/secret-scan.mjs'

describe('committed secret detection', () => {
  it('flags a real WeCom robot address but not a documented placeholder', () => {
    const address = key => `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`
    expect(findSecrets(address(crypto.randomUUID()))).toHaveLength(1)
    expect(findSecrets(address('example'))).toEqual([])
  })

  it.each([
    ['JSON keys', `"secretKey": "${'x'.repeat(20)}"`],
    ['snake case', `secret_key = "${'x'.repeat(20)}"`],
    ['environment files', `TENCENTCLOUD_SECRET_KEY=${'x'.repeat(20)}`],
    ['GitHub tokens', `ghp_${'x'.repeat(36)}`],
    ['npm tokens', `npm_${'x'.repeat(36)}`],
  ])('flags %s', (_, text) => {
    expect(findSecrets(text)).not.toEqual([])
  })

  it('keeps detecting access keys', () => {
    expect(findSecrets(['AKID', 'x'.repeat(16)].join(''))).toHaveLength(1)
    expect(findSecrets('plain text')).toEqual([])
  })
})
