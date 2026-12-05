/**
 * One-shot: post a Markdown comment to a Linear issue by identifier (e.g. RA-8203).
 * Usage: node scripts/one-shot/post-linear-issue-comment.mjs RA-8203 path/to/body.md
 */
import { readFileSync } from "fs";
import { config } from "dotenv";

config();

const [identifier, bodyPath] = process.argv.slice(2);
if (!identifier || !bodyPath) {
  console.error("Usage: node scripts/one-shot/post-linear-issue-comment.mjs RA-8203 body.md");
  process.exit(1);
}

const apiKey = process.env.LINEAR_API_KEY?.trim();
if (!apiKey) {
  console.error("LINEAR_API_KEY is not set");
  process.exit(1);
}

const body = readFileSync(bodyPath, "utf8");

const gql = async (query, variables) => {
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: {
      Authorization: apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors?.length) {
    throw new Error(JSON.stringify(json.errors ?? res.status));
  }
  return json.data;
};

const teamKey = identifier.split("-")[0];
const number = Number(identifier.split("-")[1]);

const lookup = await gql(
  `query($filter: IssueFilter) {
    issues(filter: $filter, first: 1) {
      nodes { id identifier url }
    }
  }`,
  {
    filter: {
      number: { eq: number },
      team: { key: { eq: teamKey } },
    },
  },
);

const issue = lookup.issues.nodes[0];
if (!issue) {
  console.error(`Issue not found: ${identifier}`);
  process.exit(1);
}

const created = await gql(
  `mutation($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment { id url }
    }
  }`,
  { input: { issueId: issue.id, body } },
);

if (!created.commentCreate.success) {
  console.error("commentCreate failed");
  process.exit(1);
}

console.log(`Posted comment on ${issue.identifier}: ${created.commentCreate.comment.url}`);