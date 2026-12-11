/* eslint-disable indent */
import vscode, { ProviderResult } from 'vscode';
import { codiconStyles } from './codicons';

//Webpack is returning this as a string
const vscodeweb = require(`@vscode-elements/elements/dist/bundled`);

type PanelOptions = {
  fullWidth?: boolean
  fullPage?: boolean
  css?: string
};

type TreeLeafAction = "submit" | "browse";

export interface Page<T> {
  panel: vscode.WebviewPanel
  data?: T
}

export interface Button {
  id: string
  label: string
  requiresValidation?: boolean
}

export interface SelectItem {
  text: string
  description: string
  value: string
  selected?: boolean
}

export interface Tab {
  label: string
  value: string
}

export interface ComplexTab {
  label: string
  fields: Field[];
}

interface WebviewMessageRequest {
  type: "submit" | "file";
  data?: any;
}

type InputType = "text" | "number" | "color" | "date";

export class Section {
  readonly fields: Field[] = [];

  addHeading(label: string, level: 1 | 2 | 3 | 4 | 5 | 6 = 1) {
    this.addField(new Field(`heading`, level.toString(), label));
    return this;
  }

  addHorizontalRule() {
    this.addField(new Field('hr', '', ''));
    return this;
  }

  addCheckbox(id: string, label: string, description?: string, checked?: boolean) {
    const checkbox = new Field('checkbox', id, label, description);
    checkbox.default = checked ? 'checked' : '';
    this.addField(checkbox);
    return this;
  }

  addInput(id: string, label: string, description?: string, options?: { default?: string, readonly?: boolean, rows?: number, minlength?: number, maxlength?: number, regexTest?: string, inputType?: InputType, min?: number, max?: number }) {
    const input = Object.assign(new Field('input', id, label, description), options);
    this.addField(input);
    return this;
  }

  addParagraph(label: string) {
    this.addField(new Field('paragraph', '', label));
    return this;
  }

  addFile(id: string, label: string, description?: string) {
    this.addField(new Field('file', id, label, description));
    return this;
  }

  addPassword(id: string, label: string, description?: string, defaultValue?: string) {
    const password = new Field('password', id, label, description);
    password.default = defaultValue;
    this.addField(password);
    return this;
  }

  addTabs(tabs: Tab[], selected?: number) {
    const tabsField = new Field('tabs', '', '');
    if (selected !== undefined) {
      tabsField.default = String(selected);
    }
    tabsField.items = tabs;
    this.addField(tabsField);
    return this;
  }

  addComplexTabs(tabs: ComplexTab[], selected?: number) {
    const tabsField = new Field('complexTabs', '', '');
    if (selected !== undefined) {
      tabsField.default = String(selected);
    }
    tabsField.complexTabItems = tabs;
    this.addField(tabsField);
    return this;
  }

  addSelect(id: string, label: string, items: SelectItem[], description?: string, readonly?: boolean) {
    const select = new Field('select', id, label, description);
    select.items = items;
    select.readonly = readonly;
    this.addField(select);
    return this;
  }

  addTree(id: string, label: string, treeItems: TreeListItem[], description?: string, onClick: TreeLeafAction = "submit") {
    const tree = new Field('tree', id, label, description);
    tree.treeLeafAction = onClick;
    tree.treeList = treeItems;
    this.addField(tree);
    return this;
  }

  addButtons(...buttons: (Button | undefined)[]) {
    const buttonsField = new Field('buttons', '', '');
    buttonsField.items = [];
    buttons.filter(b => b).forEach(b => { if (b) buttonsField.items?.push(b); });
    this.addField(buttonsField);
    return this;
  }

  addField(field: Field) {
    this.fields.push(field);
    return this;
  }

  addBrowser(id: string, items: TreeListItem[]) {
    const browser = new Field('browser', id, '');
    browser.treeList = items;
    browser.treeLeafAction = 'browse';
    this.addField(browser);
    return this;
  }

  addTable(id: string, label: string, columns: TableColumn[], rows: TableRow[], description?: string) {
    const table = new Field('table', id, label, description);
    table.tableColumns = columns;
    table.tableRows = rows;
    this.addField(table);
    return this;
  }
}

const openedWebviews: Map<string, vscode.WebviewPanel> = new Map;

export class CustomHTML extends Section {
  private options?: PanelOptions;

  setOptions(options: PanelOptions) {
    this.options = options;
    return this;
  }

  protected getSpecificScript() {
    return "";
  }

  protected getHTML(panel: vscode.WebviewPanel, title: string) {
    const notInputFields = [`submit`, `buttons`, `tree`, `hr`, `paragraph`, `tabs`, `complexTabs`, 'browser', 'heading', 'table'] as FieldType[];
    const trees = this.fields.filter(field => [`tree`, 'browser'].includes(field.type));

    const complexTabFields = this.fields.filter(field => field.type === `complexTabs`).map(tabs => tabs.complexTabItems?.map(tab => tab.fields));
    const allFields = [...this.fields, ...complexTabFields.flat(2)].filter(cField => cField) as Field[];

    return /*html*/`
    <!DOCTYPE html>
    <html lang="en">

    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${title}</title>

        <script type="module">${vscodeweb}</script>
        <style>
            ${codiconStyles}

            @media only screen and (min-width: 750px) {
              #laforma {
                padding-left: ${this.options?.fullWidth || this.options?.fullPage ? '0' : '15'}%;
                padding-right: ${this.options?.fullWidth || this.options?.fullPage ? '0' : '15'}%;
              }
            }

            #laforma {
              margin: ${this.options?.fullPage ? /*css*/ "0" : "2em 2em 2em 2em"};
            }

            vscode-tree {
              width: 100%;
            }

            .long-input {
              width: 100%;
            }

            .short-input {
              width: 15%;
            }

            .date-input {
              width: 12em;
            }

            :root{
              --dropdown-z-index: 666;
            }

            vscode-split-layout {
              width: 100vw;
              height: 100vh;
            }

            [slot="start"],
            [slot="end"]{
              overflow: auto;
            }

            pre{
              background-color: var(--vscode-textPreformat-background);
            }
            ${this.options?.css || ""}
        </style>
    </head>

    <body>
    ${this.options?.fullPage ?
        this.fields.map(field => field.getHTML()).join(``) :
      /* html */ `
      <form id="laforma">
        ${this.fields.map(field => field.getHTML()).join(``)}
      </form>
        `
      }
    </body>

    <script>
        (function () {
            const vscode = acquireVsCodeApi();

            // New: many button that can be pressed to submit
            const groupButtons = ${JSON.stringify(allFields.filter(field => field.type == `buttons`).map(field => field.items).flat())};

            // Input fields that can be validated
            const inputFields = ${JSON.stringify(allFields.filter(field => field.type == `input`))};

            // Available trees in the fields, though only one is supported.
            const trees = [${trees.map(field => `'${field.id}'`).join(`,`)}];

            // Fields which required a file path
            const filefields = [${allFields.filter(field => field.type == `file`).map(field => `'${field.id}'`).join(`,`)}];

            // Fields which are checkboxes
            const checkboxes = [${allFields.filter(field => field.type == `checkbox`).map(field => `'${field.id}'`).join(`,`)}];

            // Subsettings controlled by another checkbox.
            const dependentFields = ${JSON.stringify(allFields.filter(field => field.enabledBy).map(field => ({ id: field.id, type: field.type, enabledBy: field.enabledBy, readonly: field.readonly === true })))};

            // Fields that have value which can be returned
            const submitfields = [${allFields.filter(field => !notInputFields.includes(field.type)).map(field => `'${field.id}'`).join(`,`)}];

            window.addEventListener('message', event => {
              const response = event.data;

              if (response.type === 'update') {
                const newValue = response.value;
                const field = document.getElementById(response.field);
                if (response.field && response.value) {
                  const field = document.getElementById(response.field);
                  if (field) {
                    field.value = newValue;
                    let innerInput = field.shadowRoot?.querySelector("input");
                    if (innerInput) {
                      innerInput.value = newValue;
                    }
                  }
                  validateInputs(response.field);
                }
              }
            });

            const validateInputs = (optionalId) => {
              const testFields = optionalId ? inputFields.filter(theField => theField.id === optionalId) : inputFields

              let isValid = true;

              for (const field of testFields) {
                const fieldElement = document.getElementById(field.id);
                const currentValue = fieldElement.value || "";

                let isInvalid = false;

                if (field.minlength && currentValue.length < field.minlength) isInvalid = true;
                if (field.maxlength && currentValue.length > field.maxlength) isInvalid = true;
                if (field.regexTest) {
                  if (!(new RegExp(field.regexTest)).test(currentValue)) {
                    isInvalid = true;
                  }
                }

                if(field.inputType === "number"){
                  const numberValue = Number(currentValue);
                  isInvalid = isNaN(numberValue) ||
                    (field.min !== undefined && numberValue < Number(field.min)) ||
                    (field.max !== undefined && numberValue > Number(field.max));
                }

                if (isInvalid) {
                  fieldElement.setAttribute("invalid", "true");
                  isValid = false;
                } else {
                  fieldElement.removeAttribute("invalid");
                }
              }

              // If not validating a specific field,
              // then we can enable/disable certain buttons
              if (!optionalId) {
                for (const fieldData of groupButtons) {
                  if (fieldData.requiresValidation) {
                    const field = fieldData.id;

                    let button = document.getElementById(field);
                    if (isValid) {
                      button.removeAttribute("disabled");
                    } else {
                      button.setAttribute("disabled", "true");
                    }
                  }
                }
              }

              return isValid;
            }

            const treeItemClick = (treeId, type, value) => {
              if(type === "browse"){
                const browseTarget = document.getElementById("browse_" + treeId);
                browseTarget.innerHTML = value;
              }
              else{
                vscode.postMessage({ type, data: {treeId, value} });
              }
            }

            const doFileRequest = (event, fieldId) => {
                if (event)
                    event.preventDefault();

                vscode.postMessage({ type: 'file', data: {field: fieldId} });
            }

            // Setup the input fields for validation
            for (const field of inputFields) {
              const fieldElement = document.getElementById(field.id);
              fieldElement.addEventListener("change", (e) => validateInputs());
            }

            // This is used to read the file in order to get the real path.
            for (const field of filefields) {
                let fileButton = document.getElementById(field + '-file');
                if (fileButton) {
                  fileButton.onclick = (event) => doFileRequest(event, field);
                }
            }

            document.addEventListener('DOMContentLoaded', () => {
              validateInputs();
              for (const field of dependentFields) {
                const element = document.getElementById(field.id);
                const parents = [];
                let parentId = field.enabledBy;
                while (parentId) {
                  parents.push(document.getElementById(parentId));
                  parentId = dependentFields.find(parent => parent.id === parentId)?.enabledBy;
                }
                const updateEnabled = () => element.disabled = field.readonly || parents.some(parent => !parent.checked);
                parents.forEach(parent => parent.addEventListener('change', updateEnabled));
                updateEnabled();
                element.closest('vscode-form-group').style.marginInlineStart = (parents.length * 1.5) + 'em';
              }
              var currentTree;
              ${trees.map(tree => /* javascript */`
                currentTree = document.getElementById('${tree.id}');
                currentTree.addEventListener('vsc-tree-select', (event) => {
                  const treeItem = event.detail[0];
                  treeItemClick('${tree.id}', '${tree.treeLeafAction}', treeItem.dataset.value);
                });`
      )}
            });
            ${this.getSpecificScript()}
        }())
    </script>

    </html>`;
  }
}

export class CustomUI extends CustomHTML {
  /**
   * If no callback is provided, a Promise will be returned.
   * If the page is already opened, it grabs the focus and return no Promise (as it's alreay handled by the first call).
   *
   * @param title the title displayed in the webview tab
   * @param checkData an optional function that can check and updates the data before they are returned. If it returns `false`, the view will stay open.
   * @returns a Promise<Page<T>> if no callback is provided
   */
  loadPage<T>(title: string, checkData?: (data: T) => ProviderResult<boolean>): Promise<Page<T>> | undefined {
    const webview = openedWebviews.get(title);
    if (webview) {
      webview.reveal();
    }
    else {
      return this.createPage(title, checkData);
    }
  }

  private createPage<T>(title: string, checkData?: (data: T) => ProviderResult<boolean>): Promise<Page<T>> | undefined {
    const panel = vscode.window.createWebviewPanel(
      `custom`,
      title,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true
      }
    );

    panel.webview.html = this.getHTML(panel, title);

    let didSubmit = false;

    openedWebviews.set(title, panel);

    const page = new Promise<Page<T>>((resolve) => {
      panel.webview.onDidReceiveMessage(
        async (message: WebviewMessageRequest) => {
          if (message.type && message.data) {
            switch (message.type) {
              case `submit`:
                if (checkData ? await checkData(message.data) : true) {
                  didSubmit = true;
                  resolve({ panel, data: message.data });
                }
                break;

              case `file`:
                const resultField = message.data.field;
                if (resultField) {
                  vscode.window.showOpenDialog({
                    canSelectFiles: true,
                    canSelectMany: false,
                    canSelectFolders: false,
                  }).then(result => {
                    if (result) {
                      panel.webview.postMessage({ type: `update`, field: resultField, value: result[0].fsPath });
                    }
                  });
                }
                break;
            }
          }
        }
      );

      panel.onDidDispose(() => {
        openedWebviews.delete(title);
        if (!didSubmit) {
          resolve({ panel });
        }
      });
    });

    return page;
  }

  protected getSpecificScript() {
    return /* javascript */ `
      const theForm = document.querySelector('#laforma');
      if(theForm) { //no form when fullpage is true
        const doDone = (event, button) => {
          console.log('submit now!!', button || 'enter pressed')
          event?.preventDefault();
          const isValid = (!button || button.requiresValidation) ? validateInputs() : true;
          if (isValid) {
            const data = { buttons: button?.id };
            new FormData(theForm).entries().forEach(([key, value]) => data[key] = value);

            // Convert checkboxes value to actual boolean
            checkboxes.forEach(checkbox => data[checkbox] = (data[checkbox] === 'on'));

            // Disabled subsettings are omitted by FormData; retain their selections.
            for (const field of dependentFields) {
              const element = document.getElementById(field.id);
              if (element.disabled) {
                data[field.id] = field.type === 'checkbox' ? element.checked : element.value;
              }
            }

            vscode.postMessage({ type: 'submit', data });
          }
        };

        //Pressing enter will submit the form
        theForm.addEventListener("submit", doDone);

        // Now many buttons can be pressed to submit
        for (const fieldData of groupButtons) {
          const button = document.getElementById(fieldData.id);

          button.onclick = () => doDone(event, fieldData);
          button.onKeyDown = () => doDone(event, fieldData);
        }
      }
    `;
  }
}

export type FieldType = "input" | "password" | "buttons" | "checkbox" | "file" | "complexTabs" | "tabs" | "tree" | "select" | "paragraph" | "hr" | "heading" | "browser" | "table";

export interface TreeListItemIcon {
  branch?: string;
  open?: string;
  leaf?: string;
}

export interface TreeListItem {
  label: string;
  subItems?: TreeListItem[];
  open?: boolean;
  selected?: boolean;
  active?: boolean;
  icons?: TreeListItemIcon;
  value?: string;
  path?: number[];
}

export interface FieldItem {
  label?: string
  value?: string
  selected?: boolean
  description?: string
  text?: string
  id?: string
}

export interface TableColumn {
  label: string
}

export interface TableRow {
  /** Values for each column, in the same order as the columns array. Supports HTML strings. */
  cells: string[]
}

export class Field {
  public items?: FieldItem[];
  public treeList?: TreeListItem[];
  public complexTabItems?: ComplexTab[];
  public tableColumns?: TableColumn[];
  public tableRows?: TableRow[];
  public default?: string;
  public readonly?: boolean;
  public enabledBy?: string;
  public rows?: number;

  public minlength?: number;
  public maxlength?: number;
  public regexTest?: string;
  public inputType?: InputType;
  public min?: number;
  public max?: number;
  public treeLeafAction?: TreeLeafAction

  constructor(readonly type: FieldType, readonly id: string, readonly label: string, readonly description?: string) {

  }

  getHTML(): string {
    this.default = typeof this.default === `string` ? this.default.replace(/"/g, `&quot;`) : undefined;

    switch (this.type) {
      case `buttons`:
        return /* html */`
          <vscode-form-group variant="settings-group">
            ${this.items?.map(item => /* html */`<vscode-button id="${item.id}" style="margin:3px">${item.label}</vscode-button>`).join(``)}
          </vscode-form-group>`;

      case 'heading':
        return /* html */ `<h${this.id}>${this.label}</h${this.id}>`;

      case `hr`:
        return /* html */ `<hr />`;

      case `checkbox`:
        return /* html */`
          <vscode-form-group variant="settings-group">
            <vscode-checkbox id="${this.id}" name="${this.id}" ${this.default === `checked` ? `checked` : ``} label="${this.label}" ${this.readonly ? `disabled` : ``}></vscode-checkbox>
            ${this.renderDescription()}
          </vscode-form-group>`;

      case `tabs`:
        return /* html */`
          <vscode-tabs selected-index="${this.default || 0}">
            ${this.items?.map(item =>
              /* html */`
              <vscode-tab-header slot="header">${item.label}</vscode-tab-header>
              <vscode-tab-panel>
                ${item.value}
              </vscode-tab-panel>`
        ).join(``)}
          </vscode-tabs>`;

      case `complexTabs`:
        return /* html */`
          <vscode-tabs selected-index="${this.default || 0}">
            ${this.complexTabItems?.map(item =>
              /* html */`
              <vscode-tab-header slot="header">${item.label}</vscode-tab-header>
              <vscode-tab-panel>
              ${item.fields.map(field => field.getHTML()).join(` `)}
              </vscode-tab-panel>`
        ).join(``)}
          </vscode-tabs>`;

      case `input`:
        const multiline = (this.rows || 1) > 1;
        const tag = multiline ? "vscode-textarea" : "vscode-textfield";
        const inputClass = this.inputType === 'color' ? `short-input` : this.inputType === 'date' ? `date-input` : `long-input`;

        if (this.inputType === 'color' && !multiline) {
          return /* html */`
            <vscode-form-group variant="settings-group">
                ${this.renderLabel()}
                ${this.renderDescription()}
                <input
                  class="${inputClass}"
                  id="${this.id}"
                  name="${this.id}"
                  type="color"
                  ${this.default ? `value="${this.default}"` : ``}
                  ${this.readonly ? `disabled` : ``}
                  style="height: 28px; padding: 0; background: transparent; border: 1px solid var(--vscode-input-border); cursor: ${this.readonly ? `not-allowed` : `pointer`};"
                />
            </vscode-form-group>`;
        }
        return /* html */`
          <vscode-form-group variant="settings-group">
              ${this.renderLabel()}
              ${this.renderDescription()}
              <${tag} class="${inputClass}" id="${this.id}" name="${this.id}"
                ${this.inputType ? `type="${this.inputType}"` : ``}
                ${this.default ? `value="${this.default}"` : ``}
                ${this.readonly ? `readonly` : ``}
                ${multiline ? `rows="${this.rows}" resize="vertical"` : ''}
                ${this.minlength ? `minlength="${this.minlength}"` : ``}
                ${this.maxlength ? `maxlength="${this.maxlength}"` : ``}
                ${this.min ? `min="${this.min}"` : ``}
                ${this.max ? `max="${this.max}"` : ``}
                ${this.inputType === 'number' ? `step="1"` : ``}
                >
              </${tag}>
          </vscode-form-group>`;

      case `paragraph`:
        return /* html */`
          <vscode-form-group variant="settings-group">
              <vscode-form-helper>${this.label}</vscode-form-helper>
          </vscode-form-group>`;

      case `file`:
        return /* html */`
          <vscode-form-group variant="settings-group">
              ${this.renderLabel()}
              ${this.renderDescription()}
              <vscode-textfield type="input" id="${this.id}" name="${this.id}" ${this.default ? `value="${this.default}"` : ``} readonly></vscode-textfield>
              <br /><br />
              <vscode-button id="${this.id}-file" secondary>Select File</vscode-button>
          </vscode-form-group>`;

      case `password`:
        return /* html */`
          <vscode-form-group variant="settings-group">
              ${this.renderLabel()}
              ${this.renderDescription()}
              <vscode-textfield type="password" id="${this.id}" name="${this.id}" ${this.default ? `value="${this.default}"` : ``}></vscode-textfield>
          </vscode-form-group>`;

      case `tree`:
        return /* html */`
          <vscode-form-group variant="settings-group">
              ${this.renderLabel()}
              ${this.renderDescription()}
              <br />
              <vscode-tree id="${this.id}"></vscode-tree>
          </vscode-form-group>`;

      case `select`:
        return /* html */`
          <vscode-form-group variant="settings-group">
              ${this.renderLabel()}
              ${this.renderDescription()}
              <vscode-single-select id="${this.id}" name="${this.id}" ${this.readonly ? `disabled` : ``}>
                  ${this.items?.map(item => /* html */`<vscode-option ${item.selected ? `selected` : ``} value="${item.value}" description="${item.text}">${item.description}</vscode-option>`).join('')}
              </vscode-single-select>
          </vscode-form-group>`;

      case `browser`:
        return /* html */`
        <vscode-split-layout initial-handle-position="20%">
          <div slot="start"><vscode-tree id="${this.id}">${this.treeList?.map(t => this.renderTreeItem(t)).join("")}</vscode-tree></div>
          <div slot="end"><div id="browse_${this.id}">${this.treeList?.at(0)?.value}</div></div>
      </vscode-split-layout>`;

      case `table`: {
        return /* html */`
          <vscode-form-group variant="settings-group">
            ${this.label ? this.renderLabel() : ``}
            ${this.renderDescription()}
            <vscode-table bordered-rows zebra resizable>
              <vscode-table-header slot="header">
                ${this.tableColumns?.map(col => /* html */`<vscode-table-header-cell>${col.label}</vscode-table-header-cell>`).join(``) ?? ``}
              </vscode-table-header>
              <vscode-table-body slot="body">
                ${this.tableRows?.map(row => /* html */`
                <vscode-table-row>
                  ${row.cells.map(cell => /* html */`<vscode-table-cell>${cell}</vscode-table-cell>`).join(``)}
                </vscode-table-row>`).join(``) ?? ``}
              </vscode-table-body>
            </vscode-table>
          </vscode-form-group>`;
      }
    }
  }

  private renderLabel() {
    return /* html */ `<vscode-label>${this.label}</vscode-label>`;
  }

  private renderDescription() {
    return this.description ? /* html */ `<vscode-form-helper>${this.description}</vscode-form-helper>` : ``;
  }

  private renderTreeItem(treeItem: TreeListItem) {
    return /* html */ `<vscode-tree-item ${treeItem.active ? "active " : " "}${treeItem.open ? "open " : " "}${treeItem.selected ? "selected " : " "}${treeItem.value ? `data-value="${treeItem.value}"` : ""}>
      ${treeItem.icons?.branch ? this.renderIcon("icon-branch", treeItem.icons?.branch) : ""}
      ${treeItem.icons?.open ? this.renderIcon("icon-branch-opened", treeItem.icons?.open) : ""}
      ${treeItem.icons?.leaf ? this.renderIcon("icon-leaf", treeItem.icons?.leaf) : ""}
      ${treeItem.label}
    </vscode-tree-item>`;
  }

  private renderIcon(slot: string, name: string) {
    return name.startsWith('/') ?
      /* html */ `<vscode-icon name="${name}" slot="${slot}"></vscode-icon>` :
      /* html */ `<img src="${name}" slot="${slot}" />`;
  }
}
