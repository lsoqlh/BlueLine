import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  /** 降级 UI；不传时用默认的错误提示 */
  fallback?: (error: Error, reset: () => void) => ReactNode
}

interface State {
  error: Error | null
}

/**
 * 路由级错误边界：捕获子组件渲染/生命周期异常，降级显示而非白屏整站。
 * 放在 <Routes> 外层，一条坏数据（如格式异常的 story）不会拖垮整个 App。 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 不让一个渲染异常打断页面；打到控制台便于排查。
    console.error('[ErrorBoundary]', error, info.componentStack)
  }

  reset = () => this.setState({ error: null })

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.fallback) return this.props.fallback(error, this.reset)
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-base text-ink">页面渲染出错了</p>
        <p className="max-w-md text-xs text-ink2">
          {error.message || '未知错误'}
        </p>
        <div className="mt-2 flex gap-3">
          <button
            type="button"
            onClick={this.reset}
            className="rounded-md border border-rule px-3 py-1.5 text-xs text-ink hover:bg-paper2"
          >
            重试
          </button>
          <button
            type="button"
            onClick={() => { window.location.href = '/' }}
            className="rounded-md border border-rule px-3 py-1.5 text-xs text-ink hover:bg-paper2"
          >
            返回首页
          </button>
        </div>
      </div>
    )
  }
}
