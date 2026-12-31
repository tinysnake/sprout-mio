import { createFileRoute, useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { EnvironmentReleasePolicy } from "../../contracts/environment";
import { EnvironmentDetail } from "../../components/environment/environment-detail";
import { environmentKindLabel } from "../../components/environment/labels";
import { PageBackLink } from "../../components/layout/page-back";
import { PageFrame } from "../../components/layout/page-frame";
import { ResultError } from "../../components/project/result-error";
import { Icon } from "../../components/ui/icon";
import {
  getProjectEnvironmentFn,
  releaseProjectEnvironmentFn,
} from "../../server/functions/environments";
import { headTitle, projectPageTitle, routeLoaderData } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/environments/$environmentId")({
  loader: ({ params }) =>
    getProjectEnvironmentFn({
      data: { projectId: params.projectId, environmentId: params.environmentId },
    }),
  head: ({ matches }) => {
    const loaderData = routeLoaderData<Awaited<ReturnType<typeof getProjectEnvironmentFn>>>(
      matches,
      "/_authed/projects/$projectId/environments/$environmentId",
    );
    return headTitle(
      projectPageTitle(
        loaderData?.ok ? environmentKindLabel(loaderData.data.kind) : "环境详情",
        matches,
      ),
    );
  },
  component: EnvironmentPage,
});

function EnvironmentPage() {
  const { projectId, environmentId } = Route.useParams();
  const loaded = Route.useLoaderData();
  const router = useRouter();

  return (
    <PageFrame
      title="环境详情"
      description={
        loaded.ok
          ? `${environmentKindLabel(loaded.data.kind)} · ${loaded.data.environmentId}`
          : "查看当前 Project 的环境、租约与资源。"
      }
      back={
        <PageBackLink to="/projects/$projectId/settings" params={{ projectId }}>
          <Icon as={ArrowLeft} />
          返回 Project settings
        </PageBackLink>
      }
      testId="environment-page"
    >
      {!loaded.ok && <ResultError error={loaded.error} testId="environment-error" />}
      {loaded.ok && (
        <EnvironmentDetail
          environment={loaded.data}
          release={(policy) =>
            releaseProjectEnvironmentFn({
              data: {
                projectId,
                environmentId,
                policy: policy as EnvironmentReleasePolicy,
              },
            })
          }
          onReleased={() => void router.invalidate()}
        />
      )}
    </PageFrame>
  );
}
