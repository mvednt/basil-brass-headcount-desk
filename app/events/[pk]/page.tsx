import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { buildEventView } from "@/lib/ui/view";
import { EventDesk } from "./EventDesk";

export const dynamic = "force-dynamic";

export default async function EventPage({ params }: { params: Promise<{ pk: string }> }) {
  const { pk } = await params;
  const db = await getDb();
  const view = await buildEventView(db, pk);
  if (!view) notFound();

  return <EventDesk view={view} />;
}
