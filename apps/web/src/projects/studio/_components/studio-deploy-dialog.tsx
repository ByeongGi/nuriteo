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
import type { DeployCredential, DeploymentTarget, DeployProvider, ProjectSite, SiteDeployment } from "@nuriteo/api-client";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { CheckboxField } from "#src/components/ui/checkbox.tsx";
import { DialogActions, DialogBackdrop, DialogDescription, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogViewport } from "#src/components/ui/dialog.tsx";
import { RadioCardGroup } from "#src/components/ui/radio-group.tsx";
import { TabsIndicator, TabsList, TabsPanel, TabsRoot, TabsTab } from "#src/components/ui/tabs.tsx";
import { TextField } from "#src/components/ui/text-field.tsx";
import { createBrowserApiClient } from "#src/lib/api/browser-client.ts";
import { readCsrfCredential } from "#src/lib/api/browser-security.ts";
import { relativeTimeLabel } from "#src/lib/relative-time.ts";
import { SHELL_ENV } from "#src/runtime/kernel/studio-kernel.ts";
import { checkDeployableFiles, deployErrorMessage, deploySite, detectOutputDirectory, failureCodeMessage, formatBytes, OUTPUT_DIRECTORY_CANDIDATES } from "@/projects/studio/_utils/site-deploy.ts";
import type { DeployableFile, DeployProgress } from "@/projects/studio/_utils/site-deploy.ts";
import { detectKernelOutputDirectory, readKernelOutput, readWorkspaceOutput, runKernelBuild } from "@/projects/studio/_utils/site-deploy-sources.ts";
import type { DeployWorkbench } from "@/projects/studio/_utils/site-deploy-sources.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

type Step = "idle" | "building" | DeployProgress["phase"] | "done";

const TARGET_LABELS: Record<DeploymentTarget, string> = { nuriteo: "Nuriteo 호스팅", netlify: "Netlify", vercel: "Vercel" };
const STEP_LABELS: Record<Step, string> = {
  idle: "",
  building: "빌드하는 중…",
  hashing: "파일을 확인하는 중…",
  uploading: "파일을 올리는 중…",
  finalizing: "배포를 마무리하는 중…",
  publishing: "서비스에 게시하는 중…",
  done: "배포를 마쳤습니다"
};
const TOKEN_HELP: Record<DeployProvider, string> = {
  netlify: "Netlify의 User settings → Applications → Personal access tokens에서 만든 토큰을 붙여 넣으세요.",
  vercel: "Vercel의 Account Settings → Tokens에서 만든 토큰을 붙여 넣으세요. 팀 범위 토큰은 아직 지원하지 않습니다."
};

/** Builds the Project and deploys its output to Nuriteo hosting, Netlify or Vercel. */
export function StudioDeployDialog({ onOpenChange, open, session }: Readonly<{
  onOpenChange: (open: boolean) => void;
  open: boolean;
  session: StudioShellSession;
}>) {
  const client = useMemo(() => createBrowserApiClient(), []);
  const project = useMemo(() => ({
    owner: session.project.ownerType === "user"
      ? { ownerType: "user" as const, ownerId: session.project.ownerId }
      : { ownerType: "organization" as const, ownerId: session.project.ownerId },
    projectId: session.project.id
  }), [session.project.id, session.project.ownerId, session.project.ownerType]);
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
      setLoadError(deployErrorMessage(cause));
      return undefined;
    }
  }, [client, project]);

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
    label: TARGET_LABELS[value],
    description: targetDescription(value, site, credentials),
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
      await updateProjectSite(client, { ...project, outputDirectory, buildCommand: command === "" ? null : command, spaFallback }, { csrfToken });
      if (!skipBuild && command !== "" && workbench !== undefined) {
        setStep("building");
        const build = await runKernelBuild(workbench, command, SHELL_ENV, setLog);
        if (!build.ok) {
          setError("빌드가 실패했습니다. 아래 로그를 확인하세요.");
          setStep("idle");
          return;
        }
      }
      const files = await collectOutput();
      const problem = checkDeployableFiles(files, site.limits);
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
      if (deployed.state === "failed") setError(failureCodeMessage(deployed.failureCode));
      else session.setEditorStatus(`${TARGET_LABELS[target]}에 배포했습니다`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error && cause.message === "build timed out" ? "빌드가 15분 안에 끝나지 않았습니다." : deployErrorMessage(cause));
      setStep("idle");
    }
  }

  async function collectOutput(): Promise<DeployableFile[]> {
    if (workbench !== undefined) {
      const directory = outputDirectory === "" ? await detectKernelOutputDirectory(workbench) ?? "dist" : outputDirectory;
      return readKernelOutput(workbench, directory);
    }
    const adapter = session.adapterRef.current;
    if (adapter === undefined) throw new Error("The workspace is not running.");
    return readWorkspaceOutput(adapter.workspace.exportBundleFiles(), outputDirectory);
  }

  async function detectDirectory(): Promise<void> {
    const found = workbench !== undefined
      ? await detectKernelOutputDirectory(workbench)
      : detectOutputDirectory((session.adapterRef.current?.workspace.exportBundleFiles() ?? []).map((file) => file.path.split("/")[0] ?? ""));
    if (found !== undefined) setOutputDirectory(found);
    else setError(`${OUTPUT_DIRECTORY_CANDIDATES.join(", ")} 폴더를 찾지 못했습니다. 먼저 빌드하거나 폴더 이름을 직접 입력하세요.`);
  }

  async function runAction(id: string, action: () => Promise<unknown>): Promise<void> {
    setBusyId(id);
    setError(undefined);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(deployErrorMessage(cause));
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <DialogRoot open={open} onOpenChange={(next) => { if (!isBusy) onOpenChange(next); }}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup aria-busy={isBusy} className="max-w-2xl">
            <DialogTitle>배포</DialogTitle>
            <DialogDescription>빌드 결과물을 올려 누구나 볼 수 있는 주소로 공개합니다. 저장하지 않은 변경도 지금 워크스페이스 기준으로 배포됩니다.</DialogDescription>
            {loadError !== undefined ? <p className="mt-4 text-sm text-danger" role="alert">{loadError}</p> : null}
            <TabsRoot defaultValue="deploy" className="mt-4">
              <TabsList>
                <TabsTab value="deploy">새 배포</TabsTab>
                <TabsTab value="history">배포 기록{deployments.length > 0 ? ` ${deployments.length}` : ""}</TabsTab>
                <TabsIndicator />
              </TabsList>
              <TabsPanel value="deploy">
                <div className="grid gap-4">
                  <RadioCardGroup disabled={isBusy} label="배포할 곳" name="deploy-target" options={targetOptions} value={target} onValueChange={(value) => setTarget(value as DeploymentTarget)} />
                  {provider !== undefined ? (
                    <ProviderCredential
                      credential={credential}
                      disabled={isBusy}
                      provider={provider}
                      onConnect={(token) => runAction(`connect-${provider}`, () => connectDeployCredential(client, { provider, token }, { csrfToken: readCsrfCredential() }))}
                      onDisconnect={() => runAction(`disconnect-${provider}`, () => disconnectDeployCredential(client, { provider }, { csrfToken: readCsrfCredential() }))}
                    />
                  ) : null}
                  <TextField
                    description={workbench === undefined ? "이 런타임에서는 빌드를 실행하지 않고 이미 있는 결과 폴더를 올립니다." : "워크스페이스 터미널과 같은 환경에서 실행합니다."}
                    disabled={isBusy || skipBuild}
                    label="빌드 명령"
                    value={buildCommand}
                    onChange={(event) => setBuildCommand(event.currentTarget.value)}
                  />
                  <div className="flex items-end gap-2">
                    <TextField className="flex-1" disabled={isBusy} label="결과 폴더" description="index.html이 들어 있는 폴더입니다." value={outputDirectory} onChange={(event) => setOutputDirectory(event.currentTarget.value.trim())} />
                    <Button type="button" size="sm" disabled={isBusy} onClick={() => void detectDirectory()}>자동으로 찾기</Button>
                  </div>
                  <CheckboxField checked={skipBuild} disabled={isBusy || workbench === undefined} label="빌드 건너뛰기" description="이미 만든 결과 폴더를 그대로 올립니다." onCheckedChange={setSkipBuild} />
                  <CheckboxField checked={spaFallback} disabled={isBusy} label="SPA 라우팅" description="없는 경로를 모두 index.html로 보냅니다. 클라이언트 라우터를 쓰는 앱이라면 켜세요." onCheckedChange={setSpaFallback} />
                  {step !== "idle" ? (
                    <p className="m-0 text-sm text-muted-foreground" role="status">{[STEP_LABELS[step], progress].filter((part) => part !== "").join(" ")}</p>
                  ) : null}
                  {log !== "" ? <pre className="m-0 max-h-48 overflow-auto rounded-md bg-subtle p-3 text-xs" aria-label="빌드 로그">{log}</pre> : null}
                  {error !== undefined ? <p className="m-0 text-sm text-danger" role="alert">{error}</p> : null}
                  {result?.url != null && result.state === "ready" ? <DeployedLinks deploymentUrl={result.url} siteUrl={siteUrlFor(target, site)} /> : null}
                </div>
              </TabsPanel>
              <TabsPanel value="history">
                <DeploymentHistory
                  busyId={busyId}
                  deployments={deployments}
                  siteUrl={site?.url ?? null}
                  onDelete={(item) => runAction(item.id, () => deleteSiteDeployment(client, { ...project, deploymentId: item.id }, { csrfToken: readCsrfCredential() }))}
                  onPromote={(item) => runAction(item.id, () => promoteSiteDeployment(client, { ...project, deploymentId: item.id }, { csrfToken: readCsrfCredential() }))}
                />
              </TabsPanel>
            </TabsRoot>
            <DialogActions>
              <Button type="button" size="sm" disabled={isBusy} onClick={() => onOpenChange(false)}>닫기</Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={isBusy || site === undefined || (provider !== undefined && credential === undefined)}
                onClick={() => void deploy()}
              >
                {isBusy ? STEP_LABELS[step] : "배포하기"}
              </Button>
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}

function targetDescription(target: DeploymentTarget, site: ProjectSite | undefined, credentials: readonly DeployCredential[]): string {
  if (target === "nuriteo") {
    return site?.hostingAvailable === false ? "이 서버에는 호스팅 도메인이 설정되어 있지 않습니다." : "이 서버가 별도 도메인에서 바로 서비스합니다.";
  }
  return credentials.some((item) => item.provider === target) ? "연결된 계정으로 배포합니다." : "개인 토큰을 연결해야 합니다.";
}

function siteUrlFor(target: DeploymentTarget, site: ProjectSite | undefined): string | null {
  if (target !== "nuriteo") return null;
  return site?.url ?? null;
}

function DeployedLinks({ deploymentUrl, siteUrl }: Readonly<{ deploymentUrl: string; siteUrl: string | null }>) {
  return (
    <p className="m-0 text-sm">
      배포 주소: <a className="text-link underline" href={deploymentUrl} rel="noopener noreferrer" target="_blank">{deploymentUrl}</a>
      {siteUrl === null ? null : <> · 사이트 주소: <a className="text-link underline" href={siteUrl} rel="noopener noreferrer" target="_blank">{siteUrl}</a></>}
    </p>
  );
}

function ProviderCredential({ credential, disabled, onConnect, onDisconnect, provider }: Readonly<{
  credential: DeployCredential | undefined;
  disabled: boolean;
  onConnect: (token: string) => Promise<void>;
  onDisconnect: () => Promise<void>;
  provider: DeployProvider;
}>) {
  const [token, setToken] = useState("");
  if (credential !== undefined) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-muted-border p-3 text-sm">
        <span>{TARGET_LABELS[provider]} 계정 <strong>{credential.accountName}</strong>에 연결되어 있습니다.</span>
        <Button type="button" size="sm" disabled={disabled} onClick={() => void onDisconnect()}>연결 해제</Button>
      </div>
    );
  }
  return (
    <div className="flex items-end gap-2">
      <TextField
        autoComplete="off"
        className="flex-1"
        description={`${TOKEN_HELP[provider]} 토큰은 암호화해 저장하며 다시 보여 주지 않습니다.`}
        disabled={disabled}
        label={`${TARGET_LABELS[provider]} 토큰`}
        type="password"
        value={token}
        onChange={(event) => setToken(event.currentTarget.value)}
      />
      <Button type="button" size="sm" disabled={disabled || token.trim() === ""} onClick={() => void onConnect(token).then(() => setToken(""))}>연결</Button>
    </div>
  );
}

function DeploymentHistory({ busyId, deployments, onDelete, onPromote, siteUrl }: Readonly<{
  busyId: string | undefined;
  deployments: readonly SiteDeployment[];
  onDelete: (item: SiteDeployment) => Promise<void>;
  onPromote: (item: SiteDeployment) => Promise<void>;
  siteUrl: string | null;
}>) {
  const now = Date.now();
  if (deployments.length === 0) return <p className="m-0 text-sm text-muted-foreground">아직 배포한 적이 없습니다.</p>;
  return (
    <div className="grid gap-2">
      {siteUrl !== null ? <p className="m-0 text-sm">사이트 주소: <a className="text-link underline" href={siteUrl} rel="noopener noreferrer" target="_blank">{siteUrl}</a></p> : null}
      <ul className="m-0 grid max-h-80 list-none gap-2 overflow-auto p-0">
        {deployments.map((item) => (
          <li key={item.id} className="grid gap-1 rounded-md border border-muted-border p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{TARGET_LABELS[item.target]}</span>
              {item.isCurrent ? <Badge size="sm" tone="accent" variant="status">현재 배포</Badge> : null}
              <DeploymentStateBadge item={item} />
              <span className="text-muted-foreground">{relativeTimeLabel(item.createdAt, now)} · {item.createdByDisplayName ?? "알 수 없는 사용자"} · 파일 {item.fileCount}개 · {formatBytes(item.totalBytes)}</span>
            </div>
            {item.url !== null && item.state === "ready" ? <a className="truncate text-link underline" href={item.url} rel="noopener noreferrer" target="_blank">{item.url}</a> : null}
            <div className="flex gap-2">
              {item.target === "nuriteo" && item.state === "ready" && !item.isCurrent ? (
                <Button type="button" size="sm" disabled={busyId !== undefined} onClick={() => void onPromote(item)}>이 배포로 되돌리기</Button>
              ) : null}
              {!item.isCurrent && item.state !== "publishing" ? (
                <Button type="button" size="sm" disabled={busyId !== undefined} onClick={() => void onDelete(item)}>삭제</Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DeploymentStateBadge({ item }: { readonly item: SiteDeployment }) {
  if (item.state === "ready") return null;
  if (item.state === "failed") return <Badge size="sm" tone="danger" variant="status">{failureCodeMessage(item.failureCode)}</Badge>;
  return <Badge size="sm" tone="warning" variant="status">{item.state === "publishing" ? "게시 중" : "올리는 중"}</Badge>;
}
