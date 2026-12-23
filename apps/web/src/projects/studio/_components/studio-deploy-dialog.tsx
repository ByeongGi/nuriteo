"use client";

import {
  connectDeployCredential,
  deleteSiteDeployment,
  disconnectDeployCredential,
  getProjectSite,
  listDeployCredentials,
  listSiteDeployments,
  promoteSiteDeployment,
  updateProjectSite
} from "@nuriteo/api-client";
import type {
  DeployCredential,
  DeploymentTarget,
  DeployProvider,
  ProjectSite,
  SiteDeployment
} from "@nuriteo/api-client";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { CheckboxField } from "#src/components/ui/checkbox.tsx";
import {
  DialogActions,
  DialogBackdrop,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogViewport
} from "#src/components/ui/dialog.tsx";
import { RadioCardGroup } from "#src/components/ui/radio-group.tsx";
import { TabsIndicator, TabsList, TabsPanel, TabsRoot, TabsTab } from "#src/components/ui/tabs.tsx";
import { TextField } from "#src/components/ui/text-field.tsx";
import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { readCsrfCredential } from "#src/lib/api/browser-security.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import { dateFormatFor, relativeTimeLabel } from "#src/lib/relative-time.ts";
import { SHELL_ENV } from "#src/runtime/kernel/studio-kernel.ts";
import {
  checkDeployableFiles,
  deployErrorMessage,
  deploySite,
  detectOutputDirectory,
  failureCodeMessage,
  formatBytes,
  OUTPUT_DIRECTORY_CANDIDATES
} from "@/projects/studio/_utils/site-deploy.ts";
import type { DeployableFile, DeployProgress } from "@/projects/studio/_utils/site-deploy.ts";
import {
  detectKernelOutputDirectory,
  readKernelOutput,
  readWorkspaceOutput,
  runKernelBuild
} from "@/projects/studio/_utils/site-deploy-sources.ts";
import type { DeployWorkbench } from "@/projects/studio/_utils/site-deploy-sources.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

type Step = "idle" | "building" | DeployProgress["phase"] | "done";

type DeployCopy = Messages["studioFeatures"]["deploy"];

function targetLabel(target: DeploymentTarget, d: DeployCopy): string {
  if (target === "nuriteo") return d.targetNuriteo;
  return target === "netlify" ? "Netlify" : "Vercel";
}

const STEP_KEYS = {
  building: "stepBuilding",
  hashing: "stepHashing",
  uploading: "stepUploading",
  finalizing: "stepFinalizing",
  publishing: "stepPublishing",
  done: "stepDone"
} as const satisfies Record<Exclude<Step, "idle">, keyof DeployCopy>;

function stepLabel(step: Step, d: DeployCopy): string {
  return step === "idle" ? "" : d[STEP_KEYS[step]];
}

const TOKEN_HELP_KEYS = { netlify: "tokenHelpNetlify", vercel: "tokenHelpVercel" } as const satisfies Record<
  DeployProvider,
  keyof DeployCopy
>;

/** Builds the Project and deploys its output to Nuriteo hosting, Netlify or Vercel. */
export function StudioDeployDialog({
  onOpenChange,
  open,
  session
}: Readonly<{
  onOpenChange: (open: boolean) => void;
  open: boolean;
  session: StudioShellSession;
}>) {
  const t = useMessages();
  const d = useMessages().studioFeatures.deploy;
  const client = useMemo(() => createBrowserApiClient(), []);
  const project = useMemo(
    () => ({
      owner:
        session.project.ownerType === "user"
          ? { ownerType: "user" as const, ownerId: session.project.ownerId }
          : { ownerType: "organization" as const, ownerId: session.project.ownerId },
      projectId: session.project.id
    }),
    [session.project.id, session.project.ownerId, session.project.ownerType]
  );
  const [site, setSite] = useState<ProjectSite>();
  const [deployments, setDeployments] = useState<readonly SiteDeployment[]>([]);
  const [credentials, setCredentials] = useState<readonly DeployCredential[]>([]);
  const [loadError, setLoadError] = useState<string>();
  const [target, setTarget] = useState<DeploymentTarget>("nuriteo");
  const [buildCommand, setBuildCommand] = useState("npm run build");
  const [outputDirectory, setOutputDirectory] = useState("dist");
  const [spaFallback, setSpaFallback] = useState(false);
  const [skipBuild, setSkipBuild] = useState(false);
  const [step, setStep] = useState<Step>("idle");
  const [progress, setProgress] = useState("");
  const [log, setLog] = useState("");
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SiteDeployment>();
  const [busyId, setBusyId] = useState<string>();
  const workbench = session.kernel?.workbench as DeployWorkbench | undefined;
  const isBusy = step !== "idle" && step !== "done";

  const refresh = useCallback(async () => {
    try {
      const [siteResult, listResult, credentialResult] = await Promise.all([
        getProjectSite(client, project),
        listSiteDeployments(client, project),
        listDeployCredentials(client)
      ]);
      setSite(siteResult.data);
      setDeployments(listResult.data.items);
      setCredentials(credentialResult.data.items);
      setLoadError(undefined);
      return siteResult.data;
    } catch (cause) {
      setLoadError(deployErrorMessage(cause, t));
      return undefined;
    }
  }, [client, project, t]);

  useEffect(() => {
    if (!open) return;
    void refresh().then((loaded) => {
      if (loaded === undefined) return;
      setBuildCommand(loaded.buildCommand ?? "npm run build");
      setOutputDirectory(loaded.outputDirectory);
      setSpaFallback(loaded.spaFallback);
      if (!loaded.hostingAvailable) setTarget("netlify");
    });
  }, [open, refresh]);

  const provider = target === "nuriteo" ? undefined : target;
  const credential = provider === undefined ? undefined : credentials.find((item) => item.provider === provider);
  const targetOptions = (["nuriteo", "netlify", "vercel"] as const).map((value) => ({
    value,
    label: targetLabel(value, d),
    description: targetDescription(value, site, credentials, d),
    disabled: value === "nuriteo" && site?.hostingAvailable === false
  }));

  async function deploy(): Promise<void> {
    if (site === undefined) return;
    setError(undefined);
    setResult(undefined);
    setLog("");
    const csrfToken = readCsrfCredential();
    try {
      const command = buildCommand.trim();
      await updateProjectSite(
        client,
        { ...project, outputDirectory, buildCommand: command === "" ? null : command, spaFallback },
        { csrfToken }
      );
      if (!skipBuild && command !== "" && workbench !== undefined) {
        setStep("building");
        const build = await runKernelBuild(workbench, command, SHELL_ENV, setLog);
        if (!build.ok) {
          setError(d.buildFailed);
          setStep("idle");
          return;
        }
      }
      const files = await collectOutput();
      const problem = checkDeployableFiles(files, site.limits, t);
      if (problem !== undefined) {
        setError(problem);
        setStep("idle");
        return;
      }
      const deployed = await deploySite({
        client,
        csrfToken,
        project,
        target,
        spaFallback,
        promote: true,
        files,
        onProgress: (next) => {
          setStep(next.phase);
          setProgress(next.phase === "uploading" ? `${next.done}/${next.total}` : "");
        }
      });
      setResult(deployed);
      setStep("done");
      if (deployed.state === "failed") setError(failureCodeMessage(deployed.failureCode, t));
      else session.setEditorStatus(formatMessage(d.deployedTo, { target: targetLabel(target, d) }));
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message === "build timed out" ? d.buildTimedOut : deployErrorMessage(cause, t)
      );
      setStep("idle");
    }
  }

  async function collectOutput(): Promise<DeployableFile[]> {
    if (workbench !== undefined) {
      const directory =
        outputDirectory === "" ? ((await detectKernelOutputDirectory(workbench)) ?? "dist") : outputDirectory;
      return readKernelOutput(workbench, directory);
    }
    const adapter = session.adapterRef.current;
    if (adapter === undefined) throw new Error("The workspace is not running.");
    return readWorkspaceOutput(adapter.workspace.exportBundleFiles(), outputDirectory);
  }

  async function detectDirectory(): Promise<void> {
    const found =
      workbench !== undefined
        ? await detectKernelOutputDirectory(workbench)
        : detectOutputDirectory(
            (session.adapterRef.current?.workspace.exportBundleFiles() ?? []).map(
              (file) => file.path.split("/")[0] ?? ""
            )
          );
    if (found !== undefined) setOutputDirectory(found);
    else setError(formatMessage(d.outputNotFound, { candidates: OUTPUT_DIRECTORY_CANDIDATES.join(", ") }));
  }

  async function runAction(id: string, action: () => Promise<unknown>): Promise<void> {
    setBusyId(id);
    setError(undefined);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(deployErrorMessage(cause, t));
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!isBusy) onOpenChange(next);
      }}
    >
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup aria-busy={isBusy} className="max-w-2xl">
            <DialogTitle>{d.title}</DialogTitle>
            <DialogDescription>{d.description}</DialogDescription>
            {loadError !== undefined ? (
              <p className="mt-4 text-sm text-danger" role="alert">
                {loadError}
              </p>
            ) : null}
            <TabsRoot defaultValue="deploy" className="mt-4">
              <TabsList>
                <TabsTab value="deploy">{d.tabNew}</TabsTab>
                <TabsTab value="history">
                  {deployments.length > 0
                    ? formatMessage(d.tabHistoryCount, { count: deployments.length })
                    : d.tabHistory}
                </TabsTab>
                <TabsIndicator />
              </TabsList>
              <TabsPanel value="deploy">
                <div className="grid gap-4">
                  <RadioCardGroup
                    disabled={isBusy}
                    label={d.targetLabel}
                    name="deploy-target"
                    options={targetOptions}
                    value={target}
                    onValueChange={(value) => setTarget(value as DeploymentTarget)}
                  />
                  {provider !== undefined ? (
                    <ProviderCredential
                      credential={credential}
                      disabled={isBusy}
                      provider={provider}
                      onConnect={(token) =>
                        runAction(`connect-${provider}`, () =>
                          connectDeployCredential(client, { provider, token }, { csrfToken: readCsrfCredential() })
                        )
                      }
                      onDisconnect={() =>
                        runAction(`disconnect-${provider}`, () =>
                          disconnectDeployCredential(client, { provider }, { csrfToken: readCsrfCredential() })
                        )
                      }
                    />
                  ) : null}
                  <TextField
                    description={workbench === undefined ? d.buildCommandNoKernel : d.buildCommandKernel}
                    disabled={isBusy || skipBuild}
                    label={d.buildCommand}
                    value={buildCommand}
                    onChange={(event) => setBuildCommand(event.currentTarget.value)}
                  />
                  <div className="flex items-end gap-2">
                    <TextField
                      className="flex-1"
                      disabled={isBusy}
                      label={d.outputDirectory}
                      description={d.outputDirectoryDescription}
                      value={outputDirectory}
                      onChange={(event) => setOutputDirectory(event.currentTarget.value.trim())}
                    />
                    <Button type="button" size="sm" disabled={isBusy} onClick={() => void detectDirectory()}>
                      {d.detect}
                    </Button>
                  </div>
                  <CheckboxField
                    checked={skipBuild}
                    disabled={isBusy || workbench === undefined}
                    label={d.skipBuild}
                    description={d.skipBuildDescription}
                    onCheckedChange={setSkipBuild}
                  />
                  <CheckboxField
                    checked={spaFallback}
                    disabled={isBusy}
                    label={d.spaFallback}
                    description={d.spaFallbackDescription}
                    onCheckedChange={setSpaFallback}
                  />
                  {step !== "idle" ? (
                    <p className="m-0 text-sm text-muted-foreground" role="status">
                      {[stepLabel(step, d), progress].filter((part) => part !== "").join(" ")}
                    </p>
                  ) : null}
                  {log !== "" ? (
                    <pre
                      className="m-0 max-h-48 overflow-auto rounded-md bg-subtle p-3 text-xs"
                      aria-label={d.buildLog}
                    >
                      {log}
                    </pre>
                  ) : null}
                  {error !== undefined ? (
                    <p className="m-0 text-sm text-danger" role="alert">
                      {error}
                    </p>
                  ) : null}
                  {result?.url != null && result.state === "ready" ? (
                    <DeployedLinks deploymentUrl={result.url} siteUrl={siteUrlFor(target, site)} />
                  ) : null}
                </div>
              </TabsPanel>
              <TabsPanel value="history">
                <DeploymentHistory
                  busyId={busyId}
                  deployments={deployments}
                  siteUrl={site?.url ?? null}
                  onDelete={(item) =>
                    runAction(item.id, () =>
                      deleteSiteDeployment(
                        client,
                        { ...project, deploymentId: item.id },
                        { csrfToken: readCsrfCredential() }
                      )
                    )
                  }
                  onPromote={(item) =>
                    runAction(item.id, () =>
                      promoteSiteDeployment(
                        client,
                        { ...project, deploymentId: item.id },
                        { csrfToken: readCsrfCredential() }
                      )
                    )
                  }
                />
              </TabsPanel>
            </TabsRoot>
            <DialogActions>
              <Button type="button" size="sm" disabled={isBusy} onClick={() => onOpenChange(false)}>
                {d.close}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={isBusy || site === undefined || (provider !== undefined && credential === undefined)}
                onClick={() => void deploy()}
              >
                {isBusy ? stepLabel(step, d) : d.submit}
              </Button>
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

function targetDescription(
  target: DeploymentTarget,
  site: ProjectSite | undefined,
  credentials: readonly DeployCredential[],
  d: DeployCopy
): string {
  if (target === "nuriteo") {
    return site?.hostingAvailable === false ? d.hostingUnavailable : d.hostingAvailable;
  }
  return credentials.some((item) => item.provider === target) ? d.accountConnected : d.tokenNeeded;
}

function siteUrlFor(target: DeploymentTarget, site: ProjectSite | undefined): string | null {
  if (target !== "nuriteo") return null;
  return site?.url ?? null;
}

function DeployedLinks({ deploymentUrl, siteUrl }: Readonly<{ deploymentUrl: string; siteUrl: string | null }>) {
  const d = useMessages().studioFeatures.deploy;
  return (
    <p className="m-0 text-sm">
      {d.deploymentUrl}{" "}
      <a className="text-link underline" href={deploymentUrl} rel="noopener noreferrer" target="_blank">
        {deploymentUrl}
      </a>
      {siteUrl === null ? null : (
        <>
          {" "}
          · {d.siteUrl}{" "}
          <a className="text-link underline" href={siteUrl} rel="noopener noreferrer" target="_blank">
            {siteUrl}
          </a>
        </>
      )}
    </p>
  );
}

function ProviderCredential({
  credential,
  disabled,
  onConnect,
  onDisconnect,
  provider
}: Readonly<{
  credential: DeployCredential | undefined;
  disabled: boolean;
  onConnect: (token: string) => Promise<void>;
  onDisconnect: () => Promise<void>;
  provider: DeployProvider;
}>) {
  const d = useMessages().studioFeatures.deploy;
  const [token, setToken] = useState("");
  const target = targetLabel(provider, d);
  if (credential !== undefined) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-muted-border p-3 text-sm">
        <span>
          {formatMessage(d.connectedBefore, { target })}
          <strong>{credential.accountName}</strong>
          {d.connectedAfter}
        </span>
        <Button type="button" size="sm" disabled={disabled} onClick={() => void onDisconnect()}>
          {d.disconnect}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-end gap-2">
      <TextField
        autoComplete="off"
        className="flex-1"
        description={formatMessage(d.tokenStored, { help: d[TOKEN_HELP_KEYS[provider]] })}
        disabled={disabled}
        label={formatMessage(d.tokenLabel, { target })}
        type="password"
        value={token}
        onChange={(event) => setToken(event.currentTarget.value)}
      />
      <Button
        type="button"
        size="sm"
        disabled={disabled || token.trim() === ""}
        onClick={() => void onConnect(token).then(() => setToken(""))}
      >
        {d.connect}
      </Button>
    </div>
  );
}

function DeploymentHistory({
  busyId,
  deployments,
  onDelete,
  onPromote,
  siteUrl
}: Readonly<{
  busyId: string | undefined;
  deployments: readonly SiteDeployment[];
  onDelete: (item: SiteDeployment) => Promise<void>;
  onPromote: (item: SiteDeployment) => Promise<void>;
  siteUrl: string | null;
}>) {
  const t = useMessages();
  const d = useMessages().studioFeatures.deploy;
  const locale = useLocale();
  const now = Date.now();
  if (deployments.length === 0) return <p className="m-0 text-sm text-muted-foreground">{d.historyEmpty}</p>;
  return (
    <div className="grid gap-2">
      {siteUrl !== null ? (
        <p className="m-0 text-sm">
          {d.siteUrl}{" "}
          <a className="text-link underline" href={siteUrl} rel="noopener noreferrer" target="_blank">
            {siteUrl}
          </a>
        </p>
      ) : null}
      <ul className="m-0 grid max-h-80 list-none gap-2 overflow-auto p-0">
        {deployments.map((item) => (
          <li key={item.id} className="grid gap-1 rounded-md border border-muted-border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{targetLabel(item.target, d)}</span>
              {item.isCurrent ? (
                <Badge size="sm" tone="accent" variant="status">
                  {d.current}
                </Badge>
              ) : null}
              <DeploymentStateBadge item={item} />
              <span className="text-muted-foreground">
                {relativeTimeLabel(item.createdAt, now, t, dateFormatFor(locale))} ·{" "}
                {item.createdByDisplayName ?? d.unknownUser} · {formatMessage(d.fileCount, { count: item.fileCount })} ·{" "}
                {formatBytes(item.totalBytes)}
              </span>
            </div>
            {item.url !== null && item.state === "ready" ? (
              <a className="truncate text-link underline" href={item.url} rel="noopener noreferrer" target="_blank">
                {item.url}
              </a>
            ) : null}
            <div className="flex gap-2">
              {item.target === "nuriteo" && item.state === "ready" && !item.isCurrent ? (
                <Button type="button" size="sm" disabled={busyId !== undefined} onClick={() => void onPromote(item)}>
                  {d.promote}
                </Button>
              ) : null}
              {!item.isCurrent && item.state !== "publishing" ? (
                <Button type="button" size="sm" disabled={busyId !== undefined} onClick={() => void onDelete(item)}>
                  {d.delete}
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DeploymentStateBadge({ item }: { readonly item: SiteDeployment }) {
  const t = useMessages();
  const d = useMessages().studioFeatures.deploy;
  if (item.state === "ready") return null;
  if (item.state === "failed")
    return (
      <Badge size="sm" tone="danger" variant="status">
        {failureCodeMessage(item.failureCode, t)}
      </Badge>
    );
  return (
    <Badge size="sm" tone="warning" variant="status">
      {item.state === "publishing" ? d.publishing : d.uploading}
    </Badge>
  );
}
