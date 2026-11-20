//! Daemon scheduling policy. Exhaustive matching makes every new method choose
//! a timeout and cancellation policy independently of its browser effect class.
use bsk_protocol::Method;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Deadline {
    Standard,
    FullPage,
    BorrowConfirmation,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Ordinary,
    EffectAwareAction,
    FileTransfer,
}

#[derive(Clone, Copy)]
pub struct ExecutionPolicy {
    pub deadline: Deadline,
    pub response_grace: bool,
    pub cancel_at_deadline: bool,
    pub outcome: Outcome,
}

pub fn execution_policy(method: &Method) -> ExecutionPolicy {
    use Method::*;
    const ORDINARY: ExecutionPolicy = ExecutionPolicy {
        deadline: Deadline::Standard,
        response_grace: false,
        cancel_at_deadline: false,
        outcome: Outcome::Ordinary,
    };
    match method {
        ToolTabBorrow => ExecutionPolicy {
            deadline: Deadline::BorrowConfirmation,
            cancel_at_deadline: true,
            ..ORDINARY
        },
        ToolNavigate | ToolNavigateBack | ToolNavigateForward | ToolReload => ExecutionPolicy {
            response_grace: true,
            cancel_at_deadline: true,
            outcome: Outcome::EffectAwareAction,
            ..ORDINARY
        },
        ToolWaitForNavigation | ToolWaitForElement => ExecutionPolicy {
            response_grace: true,
            ..ORDINARY
        },
        ToolClick | ToolPress | ToolWheel | ToolDrag | ToolFill | ToolSelect | ToolFocus
        | ToolBlur | ToolHover | ToolScrollTo | ToolEvaluate => ExecutionPolicy {
            cancel_at_deadline: true,
            outcome: Outcome::EffectAwareAction,
            ..ORDINARY
        },
        ToolUpload | ToolDownload => ExecutionPolicy {
            response_grace: true,
            cancel_at_deadline: true,
            outcome: Outcome::FileTransfer,
            ..ORDINARY
        },
        ToolScreenshotFullPage => ExecutionPolicy {
            deadline: Deadline::FullPage,
            cancel_at_deadline: true,
            ..ORDINARY
        },
        ToolRequestHelp => ExecutionPolicy {
            response_grace: true,
            cancel_at_deadline: true,
            ..ORDINARY
        },
        ToolCooperate
        | AuditRequest
        | LedgerRequest
        | LocalAuthPair
        | LocalAuthDevices
        | LocalAuthRevoke
        | LocalAuthRotate
        | LocalAuthSetMode
        | SystemHandshake
        | SystemPing
        | SystemStatus
        | SessionStart
        | SessionStartTracked
        | SessionRequest
        | SessionRunLog
        | SessionStop
        | SessionStopAll
        | SessionList
        // 本项目扩展方法：中断确认是控制面；pipeline 与 0.4.2 一致按普通调度，
        // 结果语义由 pipeline 自己的 requestId 与文档回执协议负责。
        | SessionInterrupt
        | ToolPipelineRead
        | ToolPipelineStep
        // 本项目管理员升级：daemon 在 IPC 层直接处理，自带总期限与逐浏览器核验，
        // 不进入会话调度队列；此处仅为穷尽匹配声明普通策略。
        | ExtensionUpdate
        | BrowserList
        | ToolSessionStart
        | ToolSessionStop
        | ToolWindowResize
        | ToolEmulate
        | ToolTabList
        | ToolTabCreate
        | ToolTabClose
        | ToolTabReturn
        | ToolTabSelect
        | ToolSnapshot
        | ToolObserve
        | ToolGetHtml
        | ToolRead
        | ToolExtract
        | ToolVideo
        | ToolScreenshot
        | ToolScreenshotRead
        | ToolScreenshotRelease
        | ToolConsole
        | ToolDebug
        | ToolNetwork
        | ToolDialogStatus
        | ToolDialogAccept
        | ToolDialogDismiss
        | ToolOperationAwait
        | ToolOperationCancel
        | ToolWaitMs
        | ToolRecordStart
        | ToolRecordStop
        | ToolRecordAwait
        | TransferBegin
        | TransferChunk
        | TransferFinish
        | TransferRead
        | TransferRelease
        | Cancel => ORDINARY,
    }
}
