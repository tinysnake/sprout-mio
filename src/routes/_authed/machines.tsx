import { createFileRoute, Outlet } from "@tanstack/react-router";
import { MachineEnrollmentProvider } from "../../components/machine/machine-enrollment-context";
import { headTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/machines")({
  head: () => headTitle("Machines"),
  component: MachinesLayout,
});

function MachinesLayout() {
  return (
    <MachineEnrollmentProvider>
      <Outlet />
    </MachineEnrollmentProvider>
  );
}
