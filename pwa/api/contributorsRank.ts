import { Octokit } from "octokit";
import { throttling } from "@octokit/plugin-throttling";
import { Contributor } from "types";
import dotenv from "dotenv";

dotenv.config();
dotenv.config({ path: `.env.local`, override: true });

const MyOctokit = Octokit.plugin(throttling);

interface Options {
  method?: string;
  url?: string;
}

function sortByContributions(a: Contributor, b: Contributor) {
  if (a.contributions < b.contributions) return 1;
  if (a.contributions > b.contributions) return -1;
  if (a.login && b.login) {
    if (a.login > b.login) return 1;
    if (a.login < b.login) return -1;
  }

  return 0;
}

export const octokit = new MyOctokit({
  auth: process.env.GITHUB_KEY,
  throttle: {
    onRateLimit: (
      retryAfter: number,
      options: Options,
      _octokit: any,
      retryCount: number
    ) => {
      console.warn(
        `Request quota exhausted for request ${options.method} ${options.url}`
      );

      if (retryCount < 1) {
        // only retries once
        console.info(`Retrying after ${retryAfter} seconds!`);
        return true;
      } else
        throw `Request quota exhausted for request ${options.method} ${options.url}`;
    },
    onSecondaryRateLimit: (_retryAfter: number, options: Options) => {
      // does not retry, only logs a warning
      console.warn(
        `SecondaryRateLimit detected for request ${options.method} ${options.url}`
      );
    },
  },
  request: {
    fetch: (url: string, opts: any) => {
      return fetch(url, {
        ...opts,
      });
    },
  },
});

export const getAllContributors = async () => {
  const contributors: Contributor[] = [];

  try {
    const REPOSITORIES_TO_IGNORE = ["symfonycon-berlin-workshop-eod"];

    const result = await octokit.rest.repos.listForOrg({
      org: "api-platform",
    });
    if (result.status !== 200) throw "oups";
    const { data } = result;

    const repositories = [
      ...data
        .map((repository) => ({ owner: "api-platform", repo: repository.name }))
        .filter(({ repo }) => !REPOSITORIES_TO_IGNORE.includes(repo)),
      { owner: "dunglas", repo: "mercure" },
      { owner: "dunglas", repo: "vulcain" },
    ];

    await Promise.all(
      repositories.map(async ({ repo, owner }) => {
        const repositoryContributors = await octokit.paginate(
          octokit.rest.repos.listContributors as any,
          {
            owner,
            repo,
            per_page: 100,
          }
        );

        repositoryContributors.forEach((contributor: Contributor) => {
          const existingContributor = contributors.find(
            (c) => c.login === contributor.login
          );
          if (existingContributor) {
            existingContributor.contributions += contributor.contributions;
            existingContributor.repos.push({
              repo,
              contributions: contributor.contributions,
              url: `https://github.com/${owner}/${repo}`,
            });
          } else {
            contributors.push({
              ...contributor,
              repos: [
                {
                  repo,
                  contributions: contributor.contributions,
                  url: `https://github.com/${owner}/${repo}`,
                },
              ],
              rank: 0,
            });
          }
        });
      })
    );

    const sortedContributors = contributors
      .filter((c) => c.login && !c.login.includes("[bot]"))
      .sort(sortByContributions)
      .map((contributor, index) => ({ ...contributor, rank: index + 1 }));

    try {
      const { data: teams } = await octokit.rest.teams.list({
        org: "api-platform",
      });
      const coreTeamMembers = await Promise.all(
        teams
          .filter((t) => t.slug.includes("core-team"))
          .map(async ({ slug }) => {
            const { data: members } = await octokit.rest.teams.listMembersInOrg({
              org: "api-platform",
              team_slug: slug,
            });
            return members;
          })
      );
      // Mutate only once every lookup has resolved: if one rejects, Promise.all rejects and we fall
      // through to the catch without having set any badge, so the result is all-or-nothing rather
      // than a nondeterministic partial set that depends on which request settled first.
      coreTeamMembers.flat().forEach((member) => {
        const contributor = sortedContributors.find(
          (c) => c.login === member.login
        );
        if (contributor) contributor.isCoreTeam = true;
      });
    } catch (e: any) {
      // Listing an organization's teams and their members requires membership in that
      // organization. A run without org access (a fork's CI, or a contributor regenerating the
      // list) cannot resolve the core-team badges, so skip them instead of failing the whole run,
      // which would wipe the entire dataset.
      console.warn(
        `Skipping core-team badges, the organization teams are not readable: ${e?.message ?? e}`
      );
    }
    const allContributors = await Promise.all(
      sortedContributors.map(async (contributor) => {
        try {
          const { data } = await octokit.rest.users.getByUsername({
            username: contributor.login || "",
          });
          if (data.blog) {
            data.blog = addHttpsToUrls(data.blog);
          }

          return {
            login: data.login,
            repos: contributor.repos,
            rank: contributor.rank,
            contributions: contributor.contributions,
            isCoreTeam: contributor.isCoreTeam,
            avatar_url: contributor.avatar_url,
            bio: data.bio,
            name: data.name,
            location: data.location,
            company: data.company,
            blog: data.blog,
          };
        } catch (e: any) {
          // Some accounts (e.g. the Copilot bot) have no public user
          // profile and return 404. Skip them instead of failing the
          // whole run, which would wipe the entire dataset.
          if (e?.status === 404) {
            console.warn(
              `Skipping contributor without a user profile: ${contributor.login}`
            );
            return null;
          }
          throw e;
        }
      })
    );
    return allContributors.filter(Boolean);
  } catch (e) {
    console.error(e);
    return [];
  }
};

const addHttpsToUrls = (url: string) => {
  if (!/^https?:\/\//i.test(url)) {
    return "https://" + url;
  }

  return url;
}
