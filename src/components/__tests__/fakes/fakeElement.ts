/**
 * As much of an element as the menus need. The tests run without a browser.
 */
export class FakeElement extends EventTarget {
    readonly classes = new Set<string>();
    readonly classList = {
        add: (name: string): Set<string> => this.classes.add(name),
        remove: (name: string): boolean => this.classes.delete(name),
        toggle: (name: string, isOn: boolean): void => {
            if (isOn) {
                this.classes.add(name);
            } else {
                this.classes.delete(name);
            }
        }
    };
    isRemoved = false;
    src = '';

    remove(): void {
        this.isRemoved = true;
    }
}
