import { createFileRoute } from "@tanstack/react-router";
import { BotDashboardPage } from "../components/bots/BotDashboardPage";
export const Route = createFileRoute("/_chat/bots/$botId")({ component: Dashboard });
function Dashboard() {
  const { botId } = Route.useParams();
  return <BotDashboardPage botId={botId} />;
}
