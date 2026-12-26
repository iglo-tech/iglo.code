import { lazy, Suspense } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";

const LazyConnectOnboardingDialog = lazy(() =>
  import("./ConnectOnboardingDialog").then((module) => ({
    default: module.ConnectOnboardingDialog,
  })),
);

export function ConnectOnboardingDialogHost() {
  if (!hasCloudPublicConfig()) return null;

  return (
    <Suspense fallback={null}>
      <LazyConnectOnboardingDialog />
    </Suspense>
  );
}
