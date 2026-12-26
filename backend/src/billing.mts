import crypto from 'node:crypto'
import fs from 'node:fs'
import { runtimePaths } from './localPaths.mjs'

export const ALIYUN_CRED_FILE = runtimePaths.credentials
const ENDPOINT = 'https://business.aliyuncs.com/'
const VERSION = '2017-12-14'

/** RFC 3986 百分号编码（阿里云要求：空格→%20、* → %2A、~ 不编码，!'() 也要编码）。 */
export function percentEncode(s: unknown) {
  return encodeURIComponent(String(s)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

/** RPC 签名：StringToSign = 方法&%2F&编码(排好序的规范化参数)，密钥是 Secret + '&'。 */
export function signRpc(params: Record<string, unknown>, secret: string, method = 'GET') {
  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&')
  const stringToSign = `${method}&${percentEncode('/')}&${percentEncode(canonical)}`
  return crypto.createHmac('sha1', `${secret}&`).update(stringToSign).digest('base64')
}

function aliyunCredentials() {
  try {
    if (!ALIYUN_CRED_FILE) return null
    const c = JSON.parse(fs.readFileSync(ALIYUN_CRED_FILE, 'utf8').replace(/^﻿/, ''))
    const id = String(c.accessKeyId ?? '').trim()
    const secret = String(c.accessKeySecret ?? '').trim()
    if (!id || !secret || id.startsWith('填') || secret.startsWith('填')) return null
    return { id, secret }
  } catch {
    return null
  }
}

/** 常见错误码翻成人话（哥看得懂、知道去哪改）。 */
function explain(code: string, message: string) {
  if (/InvalidAccessKeyId/i.test(code)) return 'AccessKey ID 不对或者已经删了'
  if (/SignatureDoesNotMatch/i.test(code)) return 'AccessKey Secret 不对'
  if (/Forbidden|NotAuthorized|NoPermission/i.test(code))
    return '这个 AccessKey 没有查费用的权限（给它的 RAM 用户加上 AliyunBSSReadOnlyAccess）'
  return `${code || '出错'}：${message || ''}`.trim()
}

async function call(action: string, extra = {}) {
  const cred = aliyunCredentials()
  if (!cred) throw new Error('请配置阿里云费用查询凭据。')
  const params: Record<string, unknown> = {
    Format: 'JSON',
    Version: VERSION,
    AccessKeyId: cred.id,
    SignatureMethod: 'HMAC-SHA1',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomUUID(),
    Action: action,
    ...extra,
  }
  const query = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&')
  const url = `${ENDPOINT}?${query}&Signature=${percentEncode(signRpc(params, cred.secret))}`
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
  const body = await res.json()
  if (!res.ok || body.Success === false || (body.Code && body.Code !== '200' && body.Code !== 'Success')) {
    throw new Error(explain(body.Code, body.Message))
  }
  if (!body.Data) throw Error('empty')
  return body.Data
}

const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100

/** 还能用的代金券：每张的余额、面值、到期时间，以及合计。 */
async function cashCoupons() {
  const data = await call('QueryCashCoupons', { EffectiveOrNot: 'true' })
  const list = ([] as Record<string, unknown>[]).concat(data.CashCoupon ?? data.CashCoupons?.CashCoupon ?? [])
  const items = list
    .filter((c) => !/expired|^used$|invalid/i.test(String(c.Status ?? '')))
    .map((c) => ({
      id: String(c.CashCouponNo ?? c.CashCouponId ?? ''),
      balance: money(c.Balance),
      nominal: money(c.NominalValue),
      expiry: String(c.ExpiryTime ?? ''),
      products: String(c.ApplicableProducts ?? ''),
    }))
    .filter((c) => c.balance > 0)
  return { items, total: money(items.reduce((s, c) => s + c.balance, 0)) }
}

/** 某天账单里和大模型有关的产品（百炼 / 灵积 / 模型服务）扣了多少：原价、代金券抵扣、现金。账单有几个小时延迟。 */
async function dailyBill(day = new Date()) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const cycle = `${day.getFullYear()}-${pad(day.getMonth() + 1)}`
  const date = `${cycle}-${pad(day.getDate())}`
  const data = await call('QueryAccountBill', {
    BillingCycle: cycle,
    BillingDate: date,
    Granularity: 'DAILY',
    IsGroupByProduct: 'true',
    PageNum: '1',
    PageSize: '100',
  })
  const rows = ([] as Record<string, unknown>[]).concat(data.Items?.Item ?? data.Items ?? [])
  const ai = rows.filter((r) =>
    /百炼|灵积|模型|dashscope|bailian|sfm/i.test(`${r.ProductName ?? ''} ${r.ProductCode ?? ''}`)
  )
  const sum = (k: string) => money(ai.reduce((s, r) => s + (Number(r[k]) || 0), 0))
  return {
    date,
    products: ai.map((r) => String(r.ProductName ?? r.ProductCode ?? '')),
    pretax: sum('PretaxGrossAmount') || sum('PretaxAmount'),
    byCoupons: money(sum('DeductedByCashCoupons') + sum('DeductedByCoupons')),
    cash: sum('CashAmount'),
  }
}

type BillingReport = {
  at: number
  day: string
  coupons: number | null
  eligible: number | null
  bill: { date: string; posted: boolean; pretax: number; cash: number; offset: number } | null
}
let cache: BillingReport | undefined, pending: Promise<BillingReport> | null
export async function billing(force = false) {
  if (!force && cache && Date.now() - cache.at < 120000 && cache.day === new Date().toDateString())
    return cache
  if (!aliyunCredentials())
    return { error: '未配置阿里云费用查询。可通过 NEKO_ALIYUN_CREDENTIALS 指定本机凭据文件。' }
  if (!pending)
    pending = Promise.allSettled([cashCoupons(), dailyBill()])
      .then(([coupons, bill]) => {
        const b = bill.status === 'fulfilled' ? bill.value : undefined
        const credit = coupons.status === 'fulfilled' ? coupons.value : undefined
        const value = {
          at: Date.now(),
          day: new Date().toDateString(),
          coupons: credit?.total ?? null,
          eligible: credit
            ? money(
                credit.items
                  .filter((x) => /通用|百炼|模型服务|dashscope|bailian|sfm/i.test(x.products))
                  .reduce((n, x) => n + x.balance, 0)
              )
            : null,
          bill: b
            ? {
                date: b.date,
                posted: b.products.length > 0,
                pretax: b.pretax,
                cash: b.cash,
                offset: b.byCoupons,
              }
            : null,
        }
        if (b && credit) cache = value
        return value
      })
      .finally(() => {
        pending = null
      })
  return pending
}
