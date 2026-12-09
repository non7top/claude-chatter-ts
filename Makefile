DOCKER_UID := $(shell id -u)
DOCKER_GID := $(shell id -g)
export DOCKER_UID
export DOCKER_GID

RUN := docker compose run --rm dev

.PHONY: build test lint package clean destroy

build:
	docker compose build

test: build
	$(RUN) npm test

lint: build
	$(RUN) npm run types:check

package: build
	rm -rf pack
	mkdir pack
	$(RUN) npm pack --pack-destination pack
	$(RUN) sh scripts/check-package.sh pack

clean:
	rm -rf dist pack

destroy:
	docker compose down -v --rmi local
