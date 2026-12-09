ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-slim

LABEL local.repo="non7top/claude-chatter-ts" \
      local.purpose="build and test the claude-chatter npm package" \
      local.lifecycle="disposable"

# Dependencies live at /node_modules, outside the bind-mounted /app, so the
# mount never hides them. Node and tsc resolve them by walking up from /app.
ENV HOME=/tmp \
    PATH=/node_modules/.bin:$PATH \
    npm_config_update_notifier=false
COPY package.json package-lock.json /
RUN npm ci && rm -rf /tmp/.npm

WORKDIR /app
