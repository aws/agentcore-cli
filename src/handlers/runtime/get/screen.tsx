import type {
  ResourceConfiguration,
  RuntimeHooksConfiguration,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router";
import { JsonDetail } from "../../../components/JsonDetail";
import { ResourceDetailScreen } from "../../../components/ResourceDetailScreen";
import type { ScreenProps } from "../../types";
import { coreOptsFromCtx } from "../../utils";

const ACTIONS = [
  {
    name: "detail",
    description: "show the full JSON definition",
    to: (id: string) => `/agentcore/runtime/get/${encodeURIComponent(id)}/json`,
  },
  {
    name: "invoke",
    description: "invoke this Runtime",
    to: (id: string) => `/agentcore/runtime/invoke/${encodeURIComponent(id)}`,
    returnsToDetails: true,
  },
  {
    name: "shell",
    description: "open an interactive terminal",
    to: (id: string) => `/agentcore/runtime/shell/${encodeURIComponent(id)}`,
    returnsToDetails: true,
  },
  {
    name: "endpoints",
    description: "list this Runtime's endpoints",
    to: (id: string) => `/agentcore/runtime/endpoint/list/${encodeURIComponent(id)}`,
  },
  {
    name: "versions",
    description: "list immutable Runtime versions",
    to: (id: string) => `/agentcore/runtime/version/list/${encodeURIComponent(id)}`,
  },
  {
    name: "exec",
    description: "run a shell command",
    to: (id: string) => `/agentcore/runtime/exec/${encodeURIComponent(id)}`,
    returnsToDetails: true,
  },
] as const;

function useRuntimeDetail({ ctx, core }: ScreenProps, runtimeId: string | undefined) {
  const opts = coreOptsFromCtx(ctx);
  return useQuery({
    queryKey: ["runtime", opts.region, runtimeId],
    queryFn: () => core.runtime.getRuntime(runtimeId!, opts),
    enabled: runtimeId !== undefined,
  });
}

export function RuntimeGetScreen(props: ScreenProps) {
  const navigate = useNavigate();
  const { runtimeId } = useParams();
  const detail = useRuntimeDetail(props, runtimeId);

  return (
    <ResourceDetailScreen
      breadcrumb={["agentcore", "runtime", "get", runtimeId ?? ""]}
      isPending={detail.isPending}
      error={detail.isError ? (detail.error as Error) : null}
      items={{
        id: detail.data?.agentRuntimeId ?? "",
        status: detail.data?.status ?? "",
        ...(detail.data?.failureReason ? { failureReason: detail.data.failureReason } : {}),
        version: detail.data?.agentRuntimeVersion ?? "",
        protocol: detail.data?.protocolConfiguration?.serverProtocol ?? "-",
        network: detail.data?.networkConfiguration?.networkMode ?? "-",
        platform: detail.data?.platformVersion ?? "-",
        arch: detail.data?.cpuConfigurations?.[0]?.architecture ?? "-",
        memory: memoryBaseline(detail.data?.resourceConfigurations),
        hooks: hookSummary(detail.data?.hooksConfiguration),
        arn: detail.data?.agentRuntimeArn ?? "",
      }}
      actions={
        runtimeId && detail.data
          ? ACTIONS.map((action) => ({
              name: action.name,
              description: action.description,
              onSelect: () =>
                navigate(action.to(runtimeId), {
                  state:
                    "returnsToDetails" in action && action.returnsToDetails
                      ? { returnOnEscape: true }
                      : undefined,
                }),
            }))
          : []
      }
      loadingLabel="loading Runtime…"
      onRetry={() => void detail.refetch()}
    />
  );
}

export function RuntimeGetJsonScreen(props: ScreenProps) {
  const { runtimeId } = useParams();
  const detail = useRuntimeDetail(props, runtimeId);

  return (
    <JsonDetail
      breadcrumb={["agentcore", "runtime", "get", runtimeId ?? "", "json"]}
      isPending={detail.isPending}
      error={detail.isError ? (detail.error as Error) : null}
      data={detail.data}
      loadingLabel="loading Runtime…"
      onRetry={() => void detail.refetch()}
    />
  );
}

/** The committed per-session memory baseline, or "-" when the runtime has none. */
function memoryBaseline(configurations: ResourceConfiguration[] | undefined): string {
  const memory = configurations?.[0]?.minimumMemoryInMiB;
  return memory === undefined ? "-" : `${memory} MiB`;
}

/** The configured lifecycle hooks, e.g. "build.warmup POST /warmup:8080", or "-". */
function hookSummary(hooks: RuntimeHooksConfiguration | undefined): string {
  const httpPost = hooks?.build?.warmup?.action?.httpPost;
  if (!httpPost?.path) return "-";
  return `build.warmup POST ${httpPost.path}${httpPost.port === undefined ? "" : `:${httpPost.port}`}`;
}
