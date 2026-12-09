import { bootWorld } from "./simulation/world";

async function main() {
  const world = await bootWorld();
  const phone = "2348000000637";
  await world.grantConsent(phone);
  
  world.llm.when("I want to cook rice for 5 people today", {
    goal: "Rice for 5 people",
    headcount: 5,
    timing: "today",
    missing: [],
  });
  
  await world.text(phone, "I want to cook rice for 5 people today");
  console.log("Outbound toPhone:", JSON.stringify(world.outbound.toPhone(phone).map((o: any) => ({ type: o.waType, text: o.body?.text?.body ?? o.body })), null, 2));
  await world.stop();
}

main().catch(console.error);
