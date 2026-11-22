# The targets every t10 sub project has (the workspace's proposals/dev-loop.md).
# CI runs make ci, after make deps.
# make test needs nothing running.

.PHONY: deps lint test ci

deps:
	npm ci

lint:
	npm run check

test:
	npm test

ci: lint test
