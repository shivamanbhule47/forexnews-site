# ForexNews.site (Cloudflare Worker + D1)

## Set up once (Cloudflare dashboard, easiest on a computer)
1. Save your old news first: open https://forexnews.site/news.json and save the file.
2. Storage & databases > D1 > Create database, name: forexnews. Tables are created automatically.
3. Workers & Pages > Create application > Hello World, name: forexnews-app > Deploy.
4. Edit code: delete everything, paste all of worker.js, Deploy.
5. forexnews-app > Bindings > Add > D1 database. Variable name: DB. Database: forexnews.
6. forexnews-app > Settings > Variables and Secrets > Add > Secret. Name: ADMIN_KEY.
   Value: a long random password (30+ characters). Keep it private.
7. Test on the workers.dev address: open /admin and publish a story.
8. Move the domain: forexnews1 > Settings > Domains & Routes > remove forexnews.site.
   Then forexnews-app > Settings > Domains & Routes > Add > Custom Domain > forexnews.site.
9. Open /admin, choose your saved news.json under "Move old news".

The old forexnews1 stays as a backup. To go back, move the domain back to it.

(Command line instead: put your D1 id in wrangler.jsonc, then `npx wrangler deploy`
and `npx wrangler secret put ADMIN_KEY`. This replaces the old files on forexnews1.)

## Publish daily
Open https://forexnews.site/admin, enter the key, fill the form, tap Save article.

Or send one request:

    curl -X POST https://forexnews.site/api/posts \
      -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
      -d '{"title":"Headline","slug":"headline","content":"Full story","description":"Short summary",
           "category":"forex-news","image":"https://...","author":"Shivam",
           "publishedAt":"2027-01-01T09:00:00+05:30","seoTitle":"","seoDescription":"",
           "tags":["USD","EUR"],"status":"published"}'

Categories: forex-news, market-analysis, economy, cryptocurrency, commodities,
central-banks, trading-guides. A future publishedAt schedules the story. status "draft" hides it.
Edit: PUT /api/posts/ID. Delete: DELETE /api/posts/ID.

## Optional settings (Settings > Variables and Secrets)
CONTACT_EMAIL, SOCIAL_X, SOCIAL_TELEGRAM, SOCIAL_YOUTUBE (full https links).
TE_CALENDAR_URL: an embed link you are permitted to use from Trading Economics.
Image uploads: create an R2 bucket and bind it as MEDIA. Without it, paste image links.

## Good to know
- The calendar is TradingView's, with a link to Trading Economics.
- The newsletter box collects emails (GET /api/subscribers with your key). It does not send mail.
- Likes are one per browser. Clearing cookies allows another like.
- Prop Firm Finder starts empty. Add only facts you have checked, in /admin.
- Built in plain JavaScript, not Astro or Blood, so it deploys as one file.
- Have the Privacy and Terms text reviewed before relying on it.
