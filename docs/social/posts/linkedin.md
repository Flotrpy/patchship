Moving one button on a website should not cost a full build and a deploy.

So I built PatchShip: Save-to-live for the React and Next.js site you already have. No full redeploy.

You save a file, press Ctrl+R on your live site, and see the change. It is built for React and Next.js, and API handlers written in Rust or Go update the same way. It also covers the usual web files, such as CSS, images and Markdown. The site stays on your own Vercel or Cloudflare account.

I measured it on real sites on Vercel's free plan. For Vite + React, a save was visible after 0.96 s in the middle case. The same change took 17.56 s with a full deploy. For Next.js it was 0.61 s and 14.29 s. That is 50 saves and 10 deploys each, and every single run is in the repository.

The most useful lesson was about caches. My first design cleared the cache after each save, and I was ready to call it instant. Then I measured it with visitors on the site: 150 of 1,324 page loads still got the old page. I had to change the design, and the README now says exactly who sees a change when.

It has clear limits. Next.js server components, new npm packages and environment variables still need a normal deploy, and Next.js works on Vercel only. Tested with Next.js 16.5.3, React 19.3.1 and Vite 8.4.5.

It is open source under the MIT license: https://github.com/Flotrpy/patchship

#React #NextJS #RustLang #Golang #WebDevelopment
