import { BadgesView } from "@/components/badges-view";
import { Shell } from "@/components/shell";
import { PageHead } from "@/components/ui";

export default function BadgesPage() {
  return (
    <Shell section="/badges">
      <PageHead title="Значки">Фарм значков отдельно от дропсов: доступные и недавно вышедшие значки, автоматический выбор стримера и прогресс.</PageHead>
      <BadgesView />
    </Shell>
  );
}
