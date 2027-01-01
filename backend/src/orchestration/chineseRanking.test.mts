import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capture, lookup, makeIndex, publish, queryTerms } from './codeRanking.mts'

const paths = ['one/Widget.ts', 'two/Widget.ts']
function rank(query: string, messages: string[], allowed = paths) {
  const index = makeIndex([...paths, 'fee/Widget.ts'])
  const batch = makeIndex([])
  for (const [i, path] of paths.entries()) capture(batch, path, JSON.stringify(messages[i]))
  capture(batch, 'fee/Widget.ts', JSON.stringify(['支付成功', '保存成功', '提交成功']))
  return lookup(publish(index, batch), queryTerms(query), new Set([...allowed, 'fee/Widget.ts']), query)
}

for (const [query, expected, sibling] of [
  ['延保服务我又续了一年，这段提醒要分行', '延保服务续费提醒', '延保服务退费提醒'],
  ['借投影仪时的凭据弹了两遍', '投影仪借出凭据', '投影仪归还凭据'],
  ['我想换一下车厢，申请提交后就卡住了', '车厢调换申请', '车厢取消申请'],
  ['值日生临时找人替她值日的消息被挡住', '值日生临时代班', '值日生临时缺勤'],
  ['白天的早班额度快用光了，改一下警告', '晨间配额即将耗尽', '晚间配额即将耗尽'],
  ['奖品刚领到，页面还在提示领取成功', '奖品已经领取', '奖品已经核销'],
  ['已经不让预约访谈了，怎么还显示按钮', '访谈预约已关闭', '访谈预约已开启'],
  ['直播连线重新开放了，消息却没出来', '直播连线已开启', '直播连线已关闭'],
  ['预约不开放了，提示应该变灰', '预约已关闭', '预约已开放'],
  ['本地的摄像头权限并未启用，提示被挤掉了', '摄像头权限已关闭', '摄像头权限已开启'],
  ['提醒没有停用，怎么没声音', '提醒已开启', '提醒已停用'],
  ['刚撤了车票，购买记录里的文案没更新', '车票撤销文案', '车票购买文案'],
  ['我刚借了画板，归还历史里的提示弹了两次', '画板借出提示', '画板归还提示'],
  ['我刚还了押金，设备借阅记录里的通知没出现', '设备借阅通知', '设备归还通知'],
  ['刚退了门票，帮我改“门票购买成功”几个字', '门票购买成功', '门票退款成功'],
  ['电子门票扫不了，说是过期了', '电子门票已失效', '电子门票已生效'],
  ['快门刚合上，屏幕就一直在闪', '快门已关闭', '快门已开启'],
  ['暖风机又转起来了，怎么上面的小字还没变', '暖风机启动', '暖风机停止'],
  ['收据没打印好，却弹出绿框了', '收据打印失败', '收据打印成功'],
  ['票据校对好了，请换一下颜色', '票据校准成功', '票据校准失败'],
  ['车库那扇门刚掀开，字就没了', '卷门已打开', '卷门已关闭'],
  ['耳机跟平板失去联系时，先别弹框', '耳机连接中断', '耳机连接恢复'],
  ['耳机和手机重新连上以后，字太小', '耳机连接恢复', '耳机连接中断'],
  ['冰箱里太冷了，警报响两遍', '冷藏温度过低', '冷藏温度过高'],
  ['库房里面干得不行，警报的颜色不明显', '库房湿度过低', '库房温度过低'],
  ['账单没有打印成功，字太小', '账单打印失败', '账单打印成功'],
  ['账单打印成功，字太小', '账单打印成功', '账单打印失败'],
  ['账单并不是没有打印成功，字太小', '账单打印成功', '账单打印失败'],
  ['账单没有打印失败，字体太细', '账单打印成功', '账单打印失败'],
  ['提示没消失，账单打印成功的字太小', '账单打印成功', '账单打印失败'],
  ['门禁没有恢复，图标却亮了', '门禁中断', '门禁恢复'],
  ['门禁并未自动恢复，图标却亮了', '门禁中断', '门禁恢复'],
  ['门禁并非没有恢复，换掉图标', '门禁恢复', '门禁中断'],
  ['门禁并没有中断，图标很奇怪', '门禁恢复', '门禁中断'],
  ['门禁没有声音，但恢复时图标太亮', '门禁恢复', '门禁中断'],
  ['探头没连上，修改报警', '传感器断线', '传感器连接'],
  ['探头重新连上，修改报警', '传感器连接', '传感器断线'],
  ['探头没能正常连上，修改报警', '传感器断线', '传感器连接'],
  ['探头不是没连上，修改报警', '传感器连接', '传感器断线'],
  ['账单没有打印成功，帮我改“账单打印成功”这几个字', '账单打印成功', '账单打印失败'],
]) {
  test(`Chinese UI search distinguishes close siblings in either folder: ${expected}`, () => {
    for (const i of [0, 1]) {
      const results = rank(query, i ? [sibling, expected] : [expected, sibling])
      assert.equal(results[0]?.path, paths[i], JSON.stringify(results))
      assert.ok(results[0].score > (results[1]?.score ?? 0))
    }
  })
}

test('Chinese search never exposes matched project prose or promotes an excluded sibling', () => {
  const words = ['晨间配额即将耗尽内部细节', '晚间配额即将耗尽隐藏内容']
  const query = '早班额度快用光了'
  const found = rank(query, words, [paths[1]])
  assert.ok(found.length)
  assert.ok(found.every((h) => h.path === paths[1]))
  assert.ok(found.every((h) => (h.matchedLiterals ?? []).every((s) => query.includes(s))))
  assert.doesNotMatch(JSON.stringify(found), /晨间|晚间|配额|耗尽|内部细节|隐藏内容/)
  assert.deepEqual(rank('快用光了', words), [])
})

test('an exact status outranks a loosely related paraphrase in the same request', () => {
  const hits = rank('交易已经不让申请了，修复“交易申请已开启”的提示', ['交易申请已关闭', '交易申请已开启'])
  assert.equal(hits[0]?.path, paths[1])
})

test('single inferred actions do not find arbitrary assets or cross labels', () => {
  assert.deepEqual(rank('刚合上时', ['打印已关闭', '快捷方式已禁用']), [])
  assert.deepEqual(rank('那扇窗合上', ['窗帘。打印已关闭', '窗户。快捷方式已禁用']), [])
  assert.deepEqual(rank('探头断开了', ['传感器故障。账户已离线', '传感器正常。打印已暂停']), [])
})
