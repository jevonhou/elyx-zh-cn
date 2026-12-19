import type { LiveStatusReport } from '../application/index.js';

export type GuiJobAction = 'apply' | 'restore' | 'recover' | 'verify';

export type GuiPrimaryCommand = 'open-app' | 'apply' | 'recover' | 'refresh' | 'choose-dest';

export interface GuiSourceAppState {
  readonly path: string;
  readonly exists: boolean;
  readonly version: string | null;
  readonly build: string | null;
  readonly arch: string | null;
  readonly signatureOk: boolean;
  readonly signatureDetail: string;
  readonly compatible: boolean;
  readonly compatibilityMessage: string;
  readonly running: boolean;
}

export interface GuiManagedState {
  readonly liveState: LiveStatusReport['liveState'];
  readonly detail: string;
  readonly lastTransactionId: string | null;
  readonly sourceAppPath: string | null;
  readonly linkedSourceRunning: boolean;
  readonly destinationAppPath: string;
  readonly destinationExists: boolean;
  readonly destinationOccupiedByUnmanaged: boolean;
  readonly destinationBlockedReason: string | null;
  readonly appliedAt: string | null;
  readonly sourceVersion: string | null;
  readonly profileId: string | null;
  readonly running: boolean;
  readonly incompleteTransactions: readonly string[];
}

export interface GuiPrimaryActionSpec {
  readonly command: GuiPrimaryCommand;
  readonly label: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly hint?: string;
}

export interface GuiCapabilities {
  readonly headline: string;
  readonly primaryAction: GuiPrimaryActionSpec;
  readonly sourceRunningConflict: boolean;
  readonly sourceRunningToQuitPath: string | null;
  readonly canApply: boolean;
  readonly canOpen: boolean;
  readonly canReveal: boolean;
  readonly canRestore: boolean;
  readonly canChangeDestination: boolean;
  readonly canVerify: boolean;
  readonly canQuitManaged: boolean;
  readonly destinationConflictReason?: string;
}

export interface GuiCatalogSummary {
  readonly locale: string;
  readonly profileId: string;
  readonly messageCount: number;
  readonly ruleCount: number;
  readonly editCount: number;
}

export interface GuiActiveJob {
  readonly jobId: string;
  readonly action: GuiJobAction;
  readonly step: number;
  readonly totalSteps: number;
  readonly label: string;
  readonly detail?: string;
  readonly startedAt: string;
}

export interface GuiDashboardState {
  readonly toolVersion: string;
  readonly os: NodeJS.Platform;
  readonly sourceApp: GuiSourceAppState;
  readonly managed: GuiManagedState;
  readonly capabilities: GuiCapabilities;
  readonly catalog: GuiCatalogSummary;
  readonly defaults: {
    readonly sourceAppPath: string;
    readonly destinationAppPath: string;
    readonly locale: string;
    readonly profileId: string;
  };
  readonly activeJob: GuiActiveJob | null;
}

export interface GuiProgressEvent {
  readonly jobId: string;
  readonly action: GuiJobAction;
  readonly status: 'running' | 'done' | 'error';
  readonly step: number;
  readonly totalSteps: number;
  readonly label: string;
  readonly detail?: string;
  readonly timestamp: string;
  readonly result?: unknown;
  readonly error?: string;
}
