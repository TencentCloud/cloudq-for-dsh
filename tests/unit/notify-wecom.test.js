import { describe, expect, it, vi } from 'vitest'
import { buildMessage, sendMessage } from '../../scripts/notify-wecom.mjs'

const release = { version: '0.7.0', skill: { from: '1.9.0', to: '1.11.0', notes: ['积分提醒'] }, plugin: ['对话提示'] }
const runUrl = 'https://github.com/TencentCloud/cloudq-for-dsh/actions/runs/1'

describe('release messages', () => {
  it('lists skill and plugin changes on success', () => {
    const message = buildMessage({ status: 'success', release, runUrl })
    for (const part of ['dsh-cloudq 0.7.0 发布成功', 'CloudQ skill 1.9.0 → 1.11.0', '积分提醒', '插件功能', '对话提示',
      'https://www.npmjs.com/package/dsh-cloudq/v/0.7.0', runUrl]) expect(message).toContain(part)
  })

  it('omits an area that did not change', () => {
    expect(buildMessage({ status: 'success', release: { version: '0.7.1', plugin: ['修复'] }, runUrl })).not.toContain('CloudQ skill')
  })

  it('names the failed step and the impact on users', () => {
    const message = buildMessage({ status: 'failure', release, step: '发布 npm', published: false, runUrl })
    for (const part of ['dsh-cloudq 0.7.0 发布失败', '失败步骤：发布 npm', '用户仍使用旧版本，不受影响', runUrl]) expect(message).toContain(part)
  })

  it('says so when npm already has the version', () => {
    expect(buildMessage({ status: 'failure', release, step: '打标签', published: true, runUrl })).toContain('npm 已发布成功')
  })

  it('still reports a failure that happened before the version was known', () => {
    expect(buildMessage({ status: 'failure', release: null, step: '测试', published: false, runUrl })).toContain('dsh-cloudq 发布失败')
  })

  it('has a test message that cannot be mistaken for a release', () => {
    const message = buildMessage({ status: 'test', release: null, runUrl })
    expect(message).toContain('通知测试')
    expect(message).not.toContain('发布成功')
  })

  it('stays inside the WeCom size limit without dropping the log link', () => {
    const message = buildMessage({ status: 'success', release: { version: '0.7.0', plugin: Array(200).fill('长'.repeat(60)) }, runUrl })
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(4096)
    expect(message).toContain(runUrl)
  })
})

describe('delivery', () => {
  const webhook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example'
  const reply = (body, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 500, json: async () => body }))

  it('posts markdown to the configured robot', async () => {
    const fetchImpl = reply({ errcode: 0 })
    await sendMessage('内容', { webhook, fetchImpl })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe(webhook)
    expect(JSON.parse(init.body)).toEqual({ msgtype: 'markdown', markdown: { content: '内容' } })
  })

  it.each([[reply({ errcode: 93000, errmsg: 'invalid webhook url' })], [reply({}, false)],
    [vi.fn(async () => { throw new Error(`connect failed ${webhook}`) })]])('fails without exposing the address', async (fetchImpl) => {
    const error = await sendMessage('内容', { webhook, fetchImpl }).catch(value => value)
    expect(error).toBeInstanceOf(Error)
    expect(`${error.message}${error.cause ?? ''}`).not.toContain('key=')
  })

  it.each([undefined, '', 'https://example.com/?key=x'])('rejects the address %s', async (value) => {
    const fetchImpl = vi.fn()
    await expect(sendMessage('内容', { webhook: value, fetchImpl })).rejects.toThrow('WECOM_WEBHOOK_URL')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
