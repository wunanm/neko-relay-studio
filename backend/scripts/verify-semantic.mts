// Offline smoke benchmark. Small, hand-written development examples only.
import { DatabaseSync } from 'node:sqlite'
import { installSemanticMemory } from '../src/orchestration/semanticMemory.mts'
import assert from 'node:assert/strict'

const pairs = [
  ['账户密码重置与身份验证', '用户忘了口令时如何重新登录'],
  ['数据每晚做一次备份', '每天凌晨自动保存一份数据库副本'],
  ['程序异常退出后恢复上一次编辑内容', '崩溃了不要把我写的东西弄丢'],
  ['日志保留七天', '运行记录必须能查到上周的'],
  ['合并请求需要两人审核', '代码入库前得有两位同事看过'],
  ['适配窄屏布局，确保内容不溢出', '手机上不能出现横向滚动条'],
  ['短信验证码五分钟内有效', '一次性校验码超过三百秒就过期'],
  ['深色模式使用低亮度背景', '晚上看屏幕太刺眼，换成暗黑主题'],
  ['不得向外部服务传输个人资料', '不要把我的隐私信息发给第三方'],
  ['图片压缩后再上传', '大照片先减小体积再发送'],
  ['键盘导航需要清晰可见的焦点', '按 Tab 的时候要能看出来选中了哪个按钮'],
  ['删除前进行二次确认', '移除文件前先弹窗问我一声'],
  ['网络超时时自动重新尝试三次', '连接等太久了再重试两三回'],
  ['金额以人民币显示，保留两位小数', '价格精确到分'],
  ['发版前先运行回归测试', '发布新版本之前验证旧功能都没坏'],
  ['导出报表统一采用微软电子表格', '下载统计结果时用 Excel 格式'],
]
const unrelated = [
  '推荐一道夏天吃的凉菜',
  '在顶部显示未读通知',
  '如何更换头像',
  '查看费用账单',
  '帮我写一首情诗',
]
const db = new DatabaseSync(':memory:')
const index = installSemanticMemory(db)
const book = { notes: pairs.map(([text], id) => ({ id: String(id), text })) }
async function search(query: string) {
  const result = await index.search('.', book, query, async () => true)
  assert.equal(result.status, 'ready')
  return result.matches.map((m) => Number(m.id))
}
try {
  let first = 0,
    topTwo = 0,
    abstained = 0
  for (const [id, [, query]] of pairs.entries()) {
    const found = await search(query)
    if (found[0] === id) first++
    else
      console.log(
        query,
        '→',
        found.map((i) => pairs[i][0])
      )
    if (found.includes(id)) topTwo++
  }
  for (const query of unrelated) if (!(await search(query)).length) abstained++
  console.log({ queries: pairs.length, first, topTwo, unrelated: unrelated.length, abstained })
} finally {
  index.close()
  db.close()
}
