// Minimal typing for the parts of jsdiff this plugin uses. The package ships
// its own declarations, but its `exports` map does not expose them to TS.
declare module "diff" {
	export interface ChangeObject<T> {
		value: T;
		added?: boolean;
		removed?: boolean;
		count?: number;
	}

	export function diffArrays<T>(
		oldArr: readonly T[],
		newArr: readonly T[],
	): Array<ChangeObject<T[]>>;

	export function diffWordsWithSpace(
		oldStr: string,
		newStr: string,
	): Array<ChangeObject<string>>;
}
