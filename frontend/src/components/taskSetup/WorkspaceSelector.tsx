import { EnvironmentPreview } from '../EnvironmentPanel'
import { paths } from './fileScope'
import { FileFields } from './FileFields'
import type { TaskPlan } from './useTaskPlan'
export function WorkspaceSelector({ plan }: { plan: TaskPlan }) {
  const { workspace } = plan.input
  const {
    discover,
    exclude,
    excludePaths,
    refs,
    testFile,
    acceptance,
    setAcceptance,
    setAutoWrite,
    setEngineering,
    engineering,
    setNative,
    batch,
    setBatch,
    batchSize,
    setBatchSize,
    exploring,
    native,
    batchReview,
    invalidBatch,
    runtime,
    inspection,
    python,
    pytest,
    projectTests,
    projectOptions,
    scope,
    hasTest,
    adapterProblem,
  } = plan.projectPlan
  const { integrationLimit, setIntegrationLimit, confirm, mcp } = plan.membership
  return (
    <>
      <div className="ne-switch">
        <label className="core-option">
          <input
            type="checkbox"
            checked={engineering}
            onChange={(e) => {
              setEngineering(e.target.checked)
              setNative(false)
              discover(false)
            }}
          />
          自主工程
        </label>
        <small>隔离工作区开发与多语言验收（Node / Python / Go / Rust）</small>
        {engineering && (
          <fieldset className="core-goals" aria-label="工程范围">
            <button
              type="button"
              aria-pressed={!exploring}
              onClick={() => {
                discover(false)
                setBatch(false)
              }}
            >
              精准范围
            </button>
            <button
              type="button"
              aria-pressed={exploring}
              onClick={() => {
                discover(true)
                setNative(false)
                setBatch(false)
                setAutoWrite(false)
                confirm('')
              }}
            >
              开放检索 · 快照
            </button>
          </fieldset>
        )}
        {exploring && (
          <label className="core-paths">
            额外排除的文件或目录
            <textarea
              className="orca-input"
              rows={2}
              value={exclude}
              onChange={(e) => excludePaths(e.target.value)}
              placeholder="每行一个相对路径，如 private"
            />
            <small>
              先发送最多 10 个匹配片段给团队。确认计划后，成员可按需检索和读取隔离基线中的 JS、TS、CSS
              业务源码，在草稿中改动指定文件，按已确认的用例隔离自测。额外业务文件可提交桌面审阅。不开放终端或网络，写回需另行确认。
            </small>
          </label>
        )}
        {engineering && !exploring && window.desktopAPI?.project && (
          <label className="core-option">
            <input
              type="checkbox"
              aria-label="原生工作区"
              checked={native}
              onChange={(e) => {
                setNative(e.target.checked)
                if (e.target.checked && acceptance === 'deliver') setAcceptance('repair')
              }}
            />
            原生工作区 · Codex / 猫猫 / 大肥鱼
          </label>
        )}
        {(native || exploring) && engineering && window.desktopAPI?.project && (
          <>
            <label className="core-option">
              <input
                type="checkbox"
                aria-label="大改动分批审阅"
                checked={batch}
                onChange={(e) => setBatch(e.currentTarget.checked)}
              />
              大改动分批审阅
            </label>
            {batch && (
              <fieldset className="neko-tiers">
                <legend>桌面端逐批核对</legend>
                <label>
                  每批路径数
                  <input
                    type="number"
                    className="orca-input"
                    min={1}
                    max={64}
                    value={batchSize.paths || ''}
                    onChange={(e) => setBatchSize({ ...batchSize, paths: Number(e.target.value) })}
                  />
                </label>
                <label>
                  每批 KiB
                  <input
                    type="number"
                    className="orca-input"
                    min={16}
                    max={512}
                    value={batchSize.kib || ''}
                    onChange={(e) => setBatchSize({ ...batchSize, kib: Number(e.target.value) })}
                  />
                </label>
                <small>
                  总计最多 96 个交付路径、1 MiB，单文件 256
                  KiB。超过每批大小的单文件单列一批。只有全部批次核对后才能统一写回。
                </small>
                {invalidBatch && <small role="alert">每批请设置 1–64 个路径、16–512 KiB。</small>}
              </fieldset>
            )}
            {native && (
              <>
                <label className="core-option">
                  单个集成步骤 Token 预算
                  <input
                    type="number"
                    min="1"
                    step="1"
                    placeholder="不限"
                    value={integrationLimit}
                    onChange={(e) => setIntegrationLimit(e.target.value)}
                  />
                </label>
                <small>
                  含返工和缓存输入。达到 80% 提醒，达到预算后暂停新调用。单次调用可能超额，留空不限。
                </small>
              </>
            )}
            {native && (
              <small>
                请给 Codex、猫猫或百炼直连大肥鱼分配开发步骤。成员可读写项目副本。
                {projectTests
                  ? 'Neko 负责集成后的构建和项目测试。'
                  : pytest
                    ? 'Codex 和大肥鱼可自测，Neko 代猫猫编译，集成后统一运行 pytest。'
                    : python
                      ? 'Neko 在独立副本中编译并运行函数用例。'
                      : 'Codex 和猫猫可执行命令，大肥鱼可试构建并运行指定 Node 测试。'}
                大肥鱼每轮请求单独计费。同一文件可以分给多人，Neko
                会按基线合并。需要自动裁决时，请在需求中指定集成成员也负责该文件。仅对可信项目启用，写回前再次确认。
              </small>
            )}
          </>
        )}
        <small>
          {engineering
            ? '同一成员可分步实现，工具调用和返工计入预算。原任务内隔离编辑、构建和返工，通用返工最多两轮。修复引入回归时恢复候选检查点。用 @ 文件或只读参考补充本地依赖。'
            : '跨模块协作、隔离草稿与联调构建 · JS / TS / JSX / TSX / CSS'}
        </small>
      </div>
      {!exploring && (
        <>
          {mcp.panel}
          {inspection.panel}
          {!python && !projectTests && runtime.panel}
          {engineering && (
            <EnvironmentPreview
              workspace={workspace.trim()}
              disabled={!!adapterProblem || !runtime.ready}
              planning={{
                adapter: 'node',
                ...projectOptions,
                native,
                engineering,
                batchReview,
                files: scope,
                references: paths(refs),
                test: hasTest ? testFile.trim() : undefined,
                live: runtime.choice,
              }}
            />
          )}
        </>
      )}
    </>
  )
}
export function ProjectFileScope({ plan }: { plan: TaskPlan }) {
  const { workspace } = plan.input
  const { files, setFiles, second, setSecond, refs, setRefs, testFile, setTestFile, split } = plan.projectPlan
  return (
    <div className="core-scope">
      <div className="core-file-list">
        <FileFields
          workspace={workspace}
          required
          name={split ? '分工 A 的文件' : '交付文件'}
          placeholder="src/main.js"
          value={files}
          change={setFiles}
        />
        {split && (
          <FileFields
            workspace={workspace}
            required
            name="分工 B 的文件"
            placeholder="src/view.js"
            value={second}
            change={setSecond}
          />
        )}
      </div>
      <small>填写相对路径，每行一个。支持新建文件。</small>
      <details>
        <summary>只读参考与本地测试{(refs || testFile) && ' · 已配置'}</summary>
        <FileFields
          workspace={workspace}
          name="只读参考文件"
          placeholder="src/types.ts"
          value={refs}
          change={setRefs}
        />
        <FileFields
          workspace={workspace}
          name="现有 Node 测试文件"
          placeholder="test/main.test.mjs"
          value={testFile}
          change={setTestFile}
          test
        />
        <small>测试文件留在本机。选择后可设置自动返工与交付。</small>
      </details>
    </div>
  )
}
export function SmartFileScope({ plan }: { plan: TaskPlan }) {
  const { workspace } = plan.input
  const {
    files,
    setFiles,
    changes,
    setChanges,
    refs,
    setRefs,
    testFile,
    setTestFile,
    autoWrite,
    setAutoWrite,
    native,
    selectedOps,
    invalidOps,
    directoryOps,
    runtime,
    python,
    pytest,
    projectTests,
    hasTest,
    generateTests,
  } = plan.projectPlan
  return (
    <>
      <details className="core-smart-scope">
        <summary>
          限定文件范围与本地测试
          {files || refs || hasTest || selectedOps.length
            ? ' · 已配置'
            : projectTests || python
              ? '（必填）'
              : '（可选）'}
        </summary>
        <FileFields
          workspace={workspace}
          name="允许交付的文件"
          placeholder={projectTests || python ? '每行一个业务源码路径' : '留空时由 Neko 提议路径'}
          value={files}
          change={setFiles}
        />
        {native && (
          <label className="core-paths">
            删除与重命名（文件或目录）
            <textarea
              className="orca-input"
              aria-label="删除与重命名"
              value={changes}
              rows={3}
              aria-invalid={invalidOps}
              onChange={(e) => setChanges(e.target.value)}
              placeholder={'- src/old.ts\nsrc/a.ts -> src/b.ts\nlib/ -> engine/'}
            />
            <small>
              {invalidOps
                ? '请核对路径。移动目录时两端都要以 / 结尾，不支持删除整个目录。'
                : '每行一项。用「- 」删除文件，用「->」重命名。移动目录请写 lib/ -> engine/，另填需修改的调用方。'}
            </small>
          </label>
        )}
        <FileFields
          workspace={workspace}
          name="只读参考"
          placeholder="src/types.ts"
          value={refs}
          change={setRefs}
        />
        {!python && !projectTests && !runtime.live && (
          <FileFields
            workspace={workspace}
            name="已有 Node 测试文件（优先使用）"
            placeholder="留空，由 Neko 按需求生成测试"
            value={testFile}
            change={setTestFile}
            test
          />
        )}
        {generateTests && !runtime.live && !native && (
          <label className="core-option">
            <input type="checkbox" checked={autoWrite} onChange={(e) => setAutoWrite(e.target.checked)} />
            自动测试覆盖全部核对项和交付文件时，允许通过后自动写入
          </label>
        )}
      </details>
      <small>
        {pytest && 'Neko 会发现并运行项目自带的 pytest 测试。'}
        {generateTests && 'Neko 会为开发任务生成验收用例。'}规划会读取已选引用
        {directoryOps.length ? '和待移动目录的路径清单' : ''}
        ，只读取已授权的交付文件。计划涉及其他已有文件时会先请你确认。
      </small>
    </>
  )
}
