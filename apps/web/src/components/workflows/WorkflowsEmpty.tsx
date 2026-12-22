import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { WorkflowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";

export function WorkflowsEmpty({
  title,
  description,
}: {
  readonly title: string;
  readonly description: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <WorkflowIcon />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

/** No server to read runs from: the one asked for has workflows off, or none is connected. */
export function WorkflowsUnavailable({ turnedOff }: { readonly turnedOff: boolean }) {
  const gt = useGT();
  return turnedOff ? (
    <WorkflowsEmpty
      title={gt`Workflows are off`}
      description={
        <T>
          Turn them on for this server in{" "}
          <Link to="/settings/labs" className="underline underline-offset-2">
            Settings → Labs
          </Link>
          .
        </T>
      }
    />
  ) : (
    <WorkflowsEmpty
      title={gt`No environment connected`}
      description={gt`Connect an environment to see its workflow runs.`}
    />
  );
}
