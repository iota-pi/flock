import { Component, type ErrorInfo, type ReactNode, Suspense } from 'react'
import * as Sentry from '@sentry/react'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import { createLogger } from 'src/utils/logger'
import { forceAppUpdate, lockThenReload } from 'src/app/appUpdate'
import { isChunkLoadError, recoverFromChunkLoadError } from 'src/app/brokenBuild'

const log = createLogger('AsyncBoundary')

type AsyncBoundaryProps = {
  children: ReactNode
  loadingFallback?: ReactNode
  errorFallback?: ReactNode | ((error: Error) => ReactNode)
}

type AsyncErrorBoundaryProps = {
  children: ReactNode
  errorFallback?: ReactNode | ((error: Error) => ReactNode)
}

type AsyncErrorBoundaryState = {
  error: Error | null
}


export function LoadingSpinner() {
  return (
    <Box
      sx={{
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        height: "100%",
        width: "100%"
      }}>
      <CircularProgress />
    </Box>
  )
}

function DefaultErrorFallback({ error }: { error: Error }) {
  const isChunkError = isChunkLoadError(error)

  if (isChunkError) {
    return (
      <Alert
        severity="error"
        action={
          <Button
            color="inherit"
            size="small"
            onClick={() => window.location.reload()}
          >
            Reload Page
          </Button>
        }
      >
        A new version of the app is available or a module failed to load.
      </Alert>
    )
  }

  return (
    <Alert severity="error">
      {error.message || 'Something went wrong while loading this view.'}
    </Alert>
  )
}

class AsyncErrorBoundary extends Component<AsyncErrorBoundaryProps, AsyncErrorBoundaryState> {
  public constructor(props: AsyncErrorBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): AsyncErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    log.error('render failed', error, errorInfo)
    if (isChunkLoadError(error)) {
      // The fallback already tells the user to reload, so there's no other warning to show
      void recoverFromChunkLoadError({ showWarning: () => {}, applyUpdate: forceAppUpdate, reload: lockThenReload })
      return
    }

    Sentry.captureException(error, {
      extra: {
        componentStack: errorInfo.componentStack,
      },
      tags: {
        boundary: 'AsyncBoundary',
      },
    })
  }

  public render(): ReactNode {
    if (this.state.error) {
      const { errorFallback } = this.props
      if (typeof errorFallback === 'function') {
        return errorFallback(this.state.error)
      }

      return errorFallback || <DefaultErrorFallback error={this.state.error} />
    }

    return this.props.children
  }
}

export default function AsyncBoundary({
  children,
  loadingFallback,
  errorFallback,
}: AsyncBoundaryProps) {
  return (
    <AsyncErrorBoundary errorFallback={errorFallback}>
      <Suspense fallback={loadingFallback === undefined ? <LoadingSpinner /> : loadingFallback}>
        {children}
      </Suspense>
    </AsyncErrorBoundary>
  )
}
