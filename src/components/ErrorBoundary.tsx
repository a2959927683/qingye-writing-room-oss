import { Component, type ReactNode } from "react";
import { navigate } from "../lib/router";

interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleGoShelf = (): void => {
    this.setState({ error: null });
    navigate("/");
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="page-shell">
        <main className="error-boundary-shell" role="alert">
          <section className="glass-strong error-boundary-card">
            <p className="error-boundary-kicker">页面渲染遇到异常</p>
            <h1 className="error-boundary-title">这个页面刚刚卡了一下</h1>
            <p className="error-boundary-desc">
              请先重试当前页面，再检查最近的修改是否已保存。刷新页面可能丢失尚未保存的内容。
            </p>
            <div className="error-boundary-actions">
              <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
                重新加载当前页
              </button>
              <button type="button" className="btn btn-outline" onClick={this.handleReload}>
                刷新页面
              </button>
              <button type="button" className="btn btn-outline" onClick={this.handleGoShelf}>
                回到书架
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}
