const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Exercise the same inline script that ships in the standalone HTML file.
const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const script = html.split("<script>")[1].split("</script>")[0].split("\nrenderAll();")[0];
const products = [
  {id:"coffee", name:"Coffee", price:450, category:"Drinks"},
  {id:"cookie", name:"Cookie", price:120, category:"Food"},
  {id:"tea", name:"Tea", price:300, category:"Drinks"}
];
const item = (id, qty=1, free=false) => ({id, qty, free});
const offer = (kind, value, minimum=0, items=[]) => ({id:kind, name:kind, kind, value, minimum, items, active:true});
const gift = {...offer("bundle", null, 0, [item("coffee",2),item("cookie",1,true)]), id:"gift", name:"Gift"};
const pair = {...offer("bundle", 380, 0, [item("tea"),item("cookie")]), id:"pair", name:"Pair"};

function setup(cart, promotions=[]) {
  const elements = {};
  const context = vm.createContext({
    localStorage: {getItem:key=>key==="simple_pos_v1"?JSON.stringify({products,cart}):null},
    document: {
      querySelectorAll:()=>[],
      getElementById:id=>elements[id]??={addEventListener(){}, classList:{toggle(){}}, dataset:{}, value:""}
    },
    window:{}
  });
  vm.runInContext(script,context);
  const state = vm.runInContext("state",context);
  state.promotions = structuredClone(promotions);
  return {state,app:context,elements};
}

test("selected-product offers include the minimum and use the full pre-discount subtotal",()=>{
  const {app,state}=setup({coffee:1});
  assert.equal(app.priceOrder().total,450);
  state.promotions=[offer("percent",20,570,[item("coffee")])];
  assert.equal(app.priceOrder().total,450);
  state.cart.cookie=1;
  const order=app.priceOrder();
  assert.equal(order.total,480);
  assert.equal(order.items[1].discount,0);
});

test("fixed discounts apply at and above the minimum, including fractional amounts",()=>{
  const {app,state}=setup({coffee:1},[offer("amount",50,450.01)]);
  assert.equal(app.priceOrder().discount,0);
  state.products[0].price=450.01;
  assert.equal(app.priceOrder().total,400.01);
  state.products[0].price=450.02;
  assert.equal(app.priceOrder().total,400.02);
});

test("best eligible deal wins, a custom discount overrides it and paused offers are ignored",()=>{
  const {app,state}=setup({coffee:1,cookie:1},[offer("percent",20),offer("amount",150)]);
  assert.equal(app.priceOrder().total,420);
  state.customDiscount=offer("percent",10);
  assert.equal(app.priceOrder().total,513);
  state.customDiscount=null;
  state.promotions[1].active=false;
  assert.equal(app.priceOrder().total,456);
});

test("a fixed amount is deducted once and cannot exceed the eligible total",()=>{
  const {app,state}=setup({coffee:1,cookie:2},[offer("amount",250,500,[item("cookie")])]);
  assert.equal(app.priceOrder().total,450);
  state.promotions[0].value=50;
  assert.equal(app.priceOrder().total,640);
});

test("multiple bundles, repeats, free units and regular products never stack with discounts",()=>{
  const {app,state}=setup({gift:2,pair:1,tea:1},[gift,pair,offer("percent",100)]);
  const order=app.priceOrder();
  assert.equal(order.total,2480);
  assert.equal(order.discount,280);
  assert.equal(order.count,9);
  const free=order.items.find(i=>i.free);
  assert.equal(free.qty,2);
  assert.equal(free.lineTotal,0);
  assert.equal(free.promotion,"Gift");
  state.products[1].name="Changed";
  assert.equal(free.name,"Cookie");
  delete state.cart.gift;
  assert.equal(app.priceOrder().total,680);
  delete state.cart.pair;
  assert.equal(app.priceOrder().total,0);
});

test("a paid and free unit of the same product can share a bundle",()=>{
  const deal=offer("bundle",null,0,[item("coffee"),item("coffee",1,true)]);
  const {app}=setup({bundle:1},[deal]);
  app.validateDeal(deal,products);
  assert.equal(app.priceOrder().total,450);
  assert.throws(()=>app.validateDeal({...deal,items:[item("coffee",2,true)]},products));
  assert.throws(()=>app.validateDeal(offer("percent",101),products));
});

test("allocated discounts reconcile down to the cent",()=>{
  const {app,state}=setup({coffee:1,cookie:1,tea:1},[offer("percent",50)]);
  state.products.forEach((p,i)=>p.price=[0.19,0.21,0.31][i]);
  const order=app.priceOrder();
  assert.equal(order.total,0.35);
  assert.equal(order.items.reduce((n,i)=>n+app.cents(i.lineTotal),0),35);
  assert.equal(order.items.reduce((n,i)=>n+app.cents(i.discount),0),36);
});

test("configuration remaps product references, accepts old files and rejects missing products",()=>{
  const {app,state}=setup({coffee:1},[gift,pair,offer("amount",15,0,[item("tea")])]);
  state.customDiscount=offer("percent",25);
  const data=JSON.parse(JSON.stringify(app.buildExportConfig()));
  assert.equal(data.customDiscount,undefined);
  const copy=app.validateImportedConfig(data);
  assert.equal(copy.promotions[0].items[0].id,copy.products[0].id);
  assert.equal(copy.promotions[0].items[1].free,true);
  assert.equal(copy.promotions[2].items[0].id,copy.products[2].id);
  assert.equal(app.validateImportedConfig({format:data.format,configVersion:1,products}).promotions.length,0);
  data.products.pop();
  assert.throws(()=>app.validateImportedConfig(data));
});

test("cash keypad handles decimals, short payments, corrections and exact amounts",()=>{
  const {app,elements}=setup({});
  vm.runInContext('pendingCheckout={paymentType:"cash",total:1.25}',app);
  for(const k of "1..244")app.enterCashKey(k);
  assert.equal(elements.cashReceivedInput.value,"1.24");
  assert.equal(elements.confirmPaymentCheckoutBtn.disabled,true);
  app.enterCashKey("Backspace");
  app.enterCashKey("6");
  assert.equal(elements.cashResultValue.textContent,"Rs 0.01");
  app.enterCashKey("Clear");
  assert.equal(elements.confirmPaymentCheckoutBtn.disabled,true);
  app.enterCashKey("Exact");
  assert.equal(elements.cashReceivedInput.value,"1.25");
  assert.equal(elements.confirmPaymentCheckoutBtn.disabled,false);
});
