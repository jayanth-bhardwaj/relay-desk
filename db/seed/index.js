import { tx, password } from "../core.js";
export async function seed(pass) {
  if (!pass || pass.length < 12)
    throw Error("Set a staging password of at least 12 characters");
  const digest = await password(pass);
  await tx(async (q, one) => {
    for (const name of ["Harbor", "Pine"]) {
      const { id: w } = await one(
        "insert into workspaces(name) values($1) on conflict(name) do update set name=excluded.name returning id",
        name,
      );
      await q(
        "insert into teams(w,name) values($1,'Support'),($1,'Billing') on conflict do nothing",
        w,
      );
      const team = (
        await one("select id from teams where w=$1 and name='Support'", w)
      ).id;
      await q(
        "insert into sla_policies(w,priority,reply,resolution) values($1,'P1',900,7200),($1,'P2',3600,28800),($1,'P3',14400,86400),($1,'P4',43200,259200) on conflict do nothing",
        w,
      );
      for (const [i, person] of (name === "Harbor"
        ? ["Olive", "Noah", "Maya", "Theo", "Lena", "Sam"]
        : ["Ari", "Zoe", "Ivy", "Kai", "Maya", "Finn"]
      ).entries()) {
        const { id } = await one(
          "insert into users(name,email,password) values($1,$2,$3) on conflict(email) do update set name=excluded.name returning id",
          person,
          person.toLowerCase() + "@relay.test",
          digest,
        );
        await q(
          "insert into memberships(w,uid,role,team_id) values($1,$2,$3,$4) on conflict do nothing",
          w,
          id,
          ["owner", "manager", "agent", "agent", "customer", "customer"][i],
          i === 2 || i === 3 ? team : null,
        );
      }
      const { next_number } = await one(
        "select next_number from workspaces where id=$1 for update",
        w,
      );
      if (next_number === 1042) {
        const t = await one(
          "insert into tickets(w,number,requester,team_id,title,priority) select w,1042,id,$2,$3,'P2' from memberships where w=$1 and role='customer' order by id limit 1 returning *",
          w,
          team,
          name === "Harbor" ? "Export is delayed" : "Invitation link expired",
        );
        await q(
          "insert into messages(w,ticket,author,visibility,body) values($1,$2,$3,'public',$4)",
          w,
          t.id,
          t.requester,
          name === "Harbor"
            ? "Our weekly export is still processing. Can you check it?"
            : "Could you resend my invitation?",
        );
        await targets(q, w, t);
        await q("update workspaces set next_number=1043 where id=$1", w);
      }
    }
  });
}
export function targets(q, w, t) {
  return q(
    "insert into targets(w,ticket,kind,cycle,duration,due_at) select w,$2,k,1,d,now()+d*interval '1 second' from sla_policies cross join lateral (values('reply',reply),('resolution',resolution)) x(k,d) where w=$1 and priority=$3",
    w,
    t.id,
    t.priority,
  );
}
