import React from 'react'

type Props = { children: React.ReactNode; root?: boolean; dismiss?: () => void }
export class ErrorBoundary extends React.Component<Props, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <section role="alert" style={{ padding: 24, overflow: 'auto' }}>
        <h2>{this.props.root ? '工作台暂时无法显示' : '此面板暂时无法显示'}</h2>
        <p>请先重试。重新加载窗口会清除尚未保存的输入。</p>
        <button type="button" className="btn-orca" onClick={() => this.setState({ failed: false })}>
          重试
        </button>
        {this.props.dismiss && (
          <button type="button" className="btn-orca" onClick={this.props.dismiss}>
            关闭
          </button>
        )}
        {this.props.root && (
          <button type="button" className="btn-orca" onClick={() => location.reload()}>
            重新加载窗口
          </button>
        )}
      </section>
    )
  }
}
