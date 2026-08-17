const URL_LIKE_PATTERN = /(?:\b[a-z][a-z0-9+.-]*:[^\s<>()\[\]{}"']*|(?<!:)\/\/[^\s<>()\[\]{}"']+|\bwww\.[^\s<>()\[\]{}"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,63}(?:\/[^\s<>()\[\]{}"']*)?|\b(?:\d{1,3}\.){3}\d{1,3}(?:\/[^\s<>()\[\]{}"']*)?)/gi

export function containsUrlLikeText(value: string): boolean {
	URL_LIKE_PATTERN.lastIndex = 0
	return URL_LIKE_PATTERN.test(value)
}

export function redactUrlLikeText(value: string): string {
	URL_LIKE_PATTERN.lastIndex = 0
	return value.replace(URL_LIKE_PATTERN, '[URL omitted]')
}
