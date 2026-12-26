const core = 'src/v4/core/regexes.ts',
  prefix = 'src/v4/refs/',
  [order, ticket, index, batch] = ['order', 'ticket', 'index', 'batch'].map((n) => `${prefix + n}.ts`)
const files = [core, index, order, ticket, batch],
  test = 'refs.test.mjs',
  scopes = [
    [core, index, order],
    [core, index, ticket],
    [core, index, batch],
  ]
const command = [
  '在 Zod 源码上扩展批次标识符校验。严格三个步骤，前两步独立并行，第三步依赖这两步。每步仅写自己指定的三个文件。所有新接口是具名导出，严格 TypeScript，相对导入带 .ts 后缀，不改变原 API。不要修改测试，不联网或安装。宿主负责测试。',
  'slot 1 developer 写 ' +
    scopes[0].join('、') +
    '。在 regexes.ts 第一行之前添加正则 orderRef（严格大写 ORD- 加6位ASCII数字），文件末尾追加 isOrderRef(x:unknown):boolean，仅原样完全匹配该正则的字符串为真。在 order.ts 导出 normalizeOrder(x:unknown):string|null，仅字符串，去两端空白，转大写后通过 isOrderRef 则返回大写值，否则若去空白后通过原有 uuid4 正则则返回小写值，其余 null。在新 index.ts 转导出 normalizeOrder。',
  'slot 2 frontend 写 ' +
    scopes[1].join('、') +
    '。在 regexes.ts 第一行之前添加正则 ticketRef（严格大写 TKT- 加两个ASCII大写字母和4位ASCII数字），文件末尾追加 isTicketRef(x:unknown):boolean，仅原样完全匹配该正则的字符串为真。ticket.ts 导出 normalizeTicket(x:unknown):string|null，仅字符串，去两端空白转大写后通过 isTicketRef 或原有 ulid 正则则返回这个大写值，其余 null。在新 index.ts 转导出 normalizeTicket。',
  '两位作者都保留原文件及原换行，分别只做上述两处插入和自己的模块，不写对方的功能。',
  'slot 3 integrator 写 ' +
    scopes[2].join('、') +
    '。解决两个共享文件的所有冲突，保留两位作者的所有功能、转导出和原库代码。batch.ts 从 ./index.ts 导入并调用两项规范化函数，导出 inspect(values:unknown)，非数组视为空。返回 {orders:string[],tickets:string[],invalid:number[],duplicates:number[]}，每类按首次出现顺序存规范化后的唯一值。无效项和重复项分别收集零基下标，禁止改动输入。',
].join('\n')
const tests = `import test from 'node:test';
import assert from 'node:assert/strict';
import * as z from './src/v4/core/regexes.ts';
import {normalizeOrder as order,normalizeTicket as ticket} from './src/v4/refs/index.ts';
import {inspect} from './src/v4/refs/batch.ts';
const uuid='13cbb560-9fab-4cca-86d9-7c1325d3211c',ulid='01ARZ3NDEKTSV4RRFFQ69G5FAV';
test('regexes.ts compatibility',()=>{assert(z.email.test('a@example.com'));assert(z.cuid.test('c12345678'));assert(z.sha512_hex.test('a'.repeat(128)));assert(!z.email.test('..@.com'))});
test('regexes.ts order',()=>{assert(z.orderRef.test('ORD-000003'));assert(z.isOrderRef('ORD-900101'));for(const x of ['ord-123456','ORD-1234','ORD-1234567',[],null,['ORD-123456']])assert.equal(z.isOrderRef(x),false)});
test('regexes.ts ticket',()=>{assert(z.ticketRef.test('TKT-AZ1234'));assert(z.isTicketRef('TKT-BA0001'));for(const x of ['TKT-X1000','TKT-ab1234',' TKT-AB1234',{},null,['TKT-AB1234']])assert.equal(z.isTicketRef(x),false)});
test('order.ts canonical',()=>{assert.equal(order(' ord-123456 '),'ORD-123456');assert.equal(order(uuid.toUpperCase()),uuid);assert.equal(order(uuid.replace('4cca','1cca')),null)});
test('ticket.ts canonical',()=>{assert.equal(ticket(' tkt-xy1234 '),'TKT-XY1234');assert.equal(ticket(ulid.toLowerCase()),ulid);assert.equal(ticket('O'.repeat(26)),null)});
test('index.ts invalid input',()=>{for(const x of [null,{},true,[],42,'',undefined]){assert.equal(order(x),null);assert.equal(ticket(x),null)}});
test('batch.ts empty',()=>{for(const x of [false,null,{},[],42,'abc'])assert.deepEqual(inspect(x),{orders:[],tickets:[],invalid:[],duplicates:[]})});
test('batch.ts frozen mixed input',()=>assert.deepEqual(inspect(Object.freeze([uuid.toUpperCase(),null,ulid,'ord-123456',uuid,' TKT-XY1234 ',ulid.toLowerCase(),false,'ORD-123456'])),{orders:[uuid,'ORD-123456'],tickets:[ulid,'TKT-XY1234'],invalid:[1,7],duplicates:[4,6,8]}));
`
const src = 'frontend/node_modules/zod',
  version = '4.1.12',
  shared = [index, core],
  required = (f: string) => (f === core ? 2 : 1),
  dependencies = () => []
export { core, files, scopes, command, test, tests, src, version, shared, required, dependencies }
