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
    localStorage: {
      data:JSON.stringify({products,cart,promotions}),
      getItem(key){return key==="simple_pos_v1"?this.data:null},
      setItem(key,value){if(key==="simple_pos_v1")this.data=value}
    },
    document: {
      querySelectorAll:()=>[],
      getElementById:id=>elements[id]??={addEventListener(){}, classList:{toggle(){}}, dataset:{}, value:""}
    },
    window:{}
  });
  vm.runInContext(script,context);
  const state = vm.runInContext("state",context);
  context.renderPos=()=>{};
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
  const {app,state}=setup({gift:2,pair:1,tea:1},[gift,pair,offer("amount",30)]);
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
  assert.equal(app.priceOrder().total,270);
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

test("every paid set adds a gift without changing the saved cart",()=>{
  const {app,state}=setup({coffee:2},[gift,offer("amount",20,0,[item("cookie")])]);
  const order=app.priceOrder();
  assert.equal(order.total,900);
  assert.equal(order.count,3);
  assert.equal(order.matches[0].qty,1);
  assert.equal(order.items.find(i=>i.free).lineTotal,0);
  assert.equal(order.lines.find(i=>i.free).id,"cookie");
  assert.equal(app.priceOrder().count,3);
  assert.equal(state.cart.cookie,undefined);
  state.cart.coffee=4;
  assert.equal(app.priceOrder().count,6);
  assert.equal(app.priceOrder().total,1800);
  state.cart.coffee=3;
  assert.equal(app.priceOrder().count,4);
  state.cart.coffee=1;
  assert.equal(app.priceOrder().count,1);
  assert.equal(app.priceOrder().hasBundles,false);
  assert.equal(app.priceOrder().total,450);
});

test("a selected cookie turns free once and is restored when the bundle breaks",()=>{
  const {app,state}=setup({},[gift]);
  app.addItem("cookie");
  app.addItem("coffee");
  assert.equal(app.priceOrder().total,570);
  app.addItem("coffee");
  const order=app.priceOrder();
  assert.equal(order.total,900);
  assert.equal(order.count,3);
  assert.equal(order.items.filter(i=>i.id==="cookie").length,1);
  assert.equal(order.items.find(i=>i.free).lineTotal,0);
  assert.equal(order.lines.filter(i=>i.id==="cookie").length,1);
  assert.equal(state.cart.cookie,1);
  assert.equal(app.loadState().cartGifts[0].reused,1);
  app.removeItem("coffee");
  assert.equal(app.priceOrder().total,570);
  assert.equal(app.priceOrder().count,2);
  assert.equal(state.cartGifts.length,0);
});

test("a tap after qualification remains paid until a second set qualifies",()=>{
  const {app}=setup({},[gift]);
  app.addItem("coffee");
  app.addItem("coffee");
  app.addItem("cookie");
  assert.equal(app.priceOrder().total,1020);
  assert.equal(app.priceOrder().count,4);
  app.addItem("coffee");
  app.addItem("coffee");
  assert.equal(app.priceOrder().total,1800);
  assert.equal(app.priceOrder().count,6);
  app.removeItem("coffee");
  assert.equal(app.priceOrder().total,1470);
  assert.equal(app.priceOrder().count,5);
});

test("one-tap bundles convert only the available quantity and restore it on removal",()=>{
  const {app}=setup({cookie:2},[gift]);
  app.addItem("gift");
  assert.equal(app.priceOrder().total,1020);
  assert.equal(app.priceOrder().count,4);
  app.addItem("gift");
  assert.equal(app.priceOrder().total,1800);
  assert.equal(app.priceOrder().count,6);
  app.removeItem("gift");
  app.removeItem("gift");
  assert.equal(app.priceOrder().total,240);
  assert.equal(app.priceOrder().count,2);
});

test("a gift with two units reuses one existing unit and supplies the missing one",()=>{
  const deal={...gift,items:[item("coffee"),item("cookie",2,true)]};
  const {app}=setup({cookie:1},[deal]);
  app.addItem("coffee");
  assert.equal(app.priceOrder().count,3);
  assert.equal(app.priceOrder().total,450);
  assert.equal(app.priceOrder().items.find(i=>i.free).qty,2);
  app.removeItem("coffee");
  assert.equal(app.priceOrder().count,1);
  assert.equal(app.priceOrder().total,120);
});

test("a converted gift cannot qualify a second bundle until released",()=>{
  const {app}=setup({cookie:1,coffee:2},[gift,pair]);
  app.addItem("tea");
  assert.equal(app.priceOrder().total,1200);
  assert.equal(app.priceOrder().count,4);
  app.removeItem("coffee");
  assert.equal(app.priceOrder().total,830);
  assert.equal(app.priceOrder().matches[0].deal.id,"pair");
});

test("another bundle's paid requirements are reserved before converting gifts",()=>{
  const {app}=setup({tea:1,cookie:1},[gift,pair]);
  app.addItem("coffee");
  app.addItem("coffee");
  const order=app.priceOrder();
  assert.equal(order.count,5);
  assert.equal(order.matches.length,2);
  assert.equal(order.total,1280);
});

test("gifts do not complete other bundles and one-tap sets keep their own gifts",()=>{
  const {app,state}=setup({coffee:2,tea:1,gift:1},[gift,pair]);
  const order=app.priceOrder();
  assert.equal(order.total,2100);
  assert.equal(order.matches.length,1);
  assert.equal(order.items.filter(i=>i.free).length,2);
  assert.equal(order.count,7);
  state.promotions[0].active=false;
  delete state.cart.gift;
  assert.equal(app.priceOrder().count,3);
  assert.equal(app.priceOrder().hasBundles,false);
});

test("mixed paid products trigger multiple gift rows and quantities",()=>{
  const deal=offer("bundle",700,0,[item("tea"),item("coffee"),item("cookie",2,true),item("tea",1,true)]);
  const {app,state}=setup({tea:2},[deal]);
  assert.equal(app.priceOrder().count,2);
  state.cart.coffee=2;
  const order=app.priceOrder();
  assert.equal(order.count,10);
  assert.equal(order.total,1400);
  assert.equal(order.items.find(i=>i.id==="cookie").qty,4);
  assert.equal(order.items.find(i=>i.id==="tea"&&i.free).qty,2);
  assert.equal(order.items.reduce((sum,i)=>sum+app.cents(i.lineTotal),0),140000);
  delete state.cart.tea;
  assert.equal(app.priceOrder().count,2);
});

test("automatic bundles repeat alongside one-tap sets and leave spare products at regular price",()=>{
  const {app,state}=setup({pair:1,tea:3,cookie:2},[pair,offer("amount",50)]);
  const order=app.priceOrder();
  assert.equal(order.total,3*380+300);
  assert.equal(order.count,7);
  assert.equal(order.matches[0].qty,2);
  assert.equal(order.items.filter(i=>!i.bundle).length,1);
  assert.equal(order.items.find(i=>!i.bundle).lineTotal,300);
  assert.equal(order.items.reduce((sum,i)=>sum+app.cents(i.lineTotal),0),144000);
  assert.equal(order.applied,null);
  delete state.cart.cookie;
  assert.equal(app.priceOrder().matches.length,0);
  assert.equal(app.priceOrder().total,1270);
  assert.equal(app.priceOrder().applied.kind,"amount");
  delete state.cart.pair;
  assert.equal(app.priceOrder().total,850);
});

test("buy two get one adds only the earned units when the gift is the same product",()=>{
  const deal=offer("bundle",null,0,[item("coffee",2),item("coffee",1,true)]);
  const {app,state}=setup({coffee:2},[deal]);
  assert.equal(app.priceOrder().count,3);
  for(let n=0;n<5;n++)app.addItem("coffee");
  const order=app.priceOrder();
  assert.equal(order.items.find(i=>i.free).qty,3);
  assert.equal(order.total,3150);
  assert.equal(order.count,10);
  assert.equal(state.cart.coffee,7);
});

test("overlapping bundles maximize combined savings and recompute after removal or pause",()=>{
  const combo={...offer("bundle",650,0,[item("coffee"),item("tea")]),id:"combo"};
  const cookies={...offer("bundle",510,0,[item("coffee"),item("cookie")]),id:"cookies"};
  const snack={...pair,value:350};
  const {app,state}=setup({coffee:1,tea:1,cookie:2},[combo,cookies,snack]);
  // 60 + 70 beats the single 100 saving.
  const order=app.priceOrder();
  assert.equal(order.discount,130);
  assert.equal(order.matches.length,2);
  assert.equal(order.count,4);
  state.cart.cookie=1;
  assert.equal(app.priceOrder().discount,100);
  state.promotions[0].active=false;
  assert.equal(app.priceOrder().discount,70);
  assert.equal(app.priceOrder().matches[0].deal.id,"pair");
});

test("a custom discount remains a manual override across automatic and one-tap matches",()=>{
  const {app,state}=setup({tea:1},[pair,offer("amount",70)]);
  state.customDiscount=offer("amount",10);
  app.addItem("cookie");
  assert.equal(app.priceOrder().total,410);
  app.addItem("pair");
  assert.equal(app.priceOrder().total,830);
  assert.equal(app.priceOrder().hasBundles,false);
  state.customDiscount=null;
  assert.equal(app.priceOrder().total,760);
});

test("declining an automatic gift leaves the price fixed and all other discounts off",()=>{
  const {app,state}=setup({coffee:2},[gift,offer("percent",50,1000)]);
  const key=app.priceOrder().lines.find(i=>i.free).key;
  app.changeGift(key);
  const order=app.priceOrder();
  assert.equal(order.hasBundles,true);
  assert.equal(order.applied,null);
  assert.equal(order.total,900);
  assert.equal(order.count,2);
  assert.equal(order.discount,0);
  assert.equal(order.subtotal,900);
  assert.equal(order.items.some(i=>i.free),false);
  assert.equal(order.removedGifts[0].qty,1);
  assert.equal(state.cart.coffee,2);
  assert.equal(app.loadState().cartGifts[0].declined,1);
  app.changeGift(key,true);
  assert.equal(app.priceOrder().count,3);
  assert.equal(app.priceOrder().discount,120);
  assert.equal(app.priceOrder().total,900);
});

test("one-tap sets expose gifts separately and keep their fixed price and paid savings",()=>{
  const deal={...gift,value:820};
  const {app}=setup({gift:2},[deal]);
  const order=app.priceOrder();
  const key=order.lines.find(i=>i.free).key;
  assert.equal(order.lines.find(i=>!i.free).items.length,1);
  app.changeGift(key);
  const partial=app.priceOrder();
  assert.equal(partial.items.find(i=>i.free).qty,1);
  assert.equal(partial.discount,280);
  assert.equal(partial.total,1640);
  app.changeGift("all");
  const declined=app.priceOrder();
  assert.equal(declined.count,4);
  assert.equal(declined.total,1640);
  assert.equal(declined.subtotal,1800);
  assert.equal(declined.discount,160);
  assert.equal(declined.removedGifts[0].qty,2);
  app.changeGift(key,true);
  assert.equal(app.priceOrder().count,5);
  app.changeGift("all",true);
  assert.equal(app.priceOrder().discount,400);
});

test("each newly earned gift starts included while earlier declines persist",()=>{
  const {app}=setup({coffee:2},[gift]);
  app.changeGift("all");
  app.addItem("tea");
  assert.equal(app.priceOrder().count,3);
  app.addItem("coffee");
  app.addItem("coffee");
  assert.equal(app.priceOrder().items.find(i=>i.free).qty,1);
  assert.equal(app.priceOrder().removedGifts[0].qty,1);
  app.removeItem("coffee");
  assert.equal(app.priceOrder().items.some(i=>i.free),false);
  app.removeItem("coffee");
  app.removeItem("coffee");
  assert.equal(app.priceOrder().removedGifts.length,0);
  app.addItem("coffee");
  assert.equal(app.priceOrder().items.find(i=>i.free).qty,1);
});

test("declined converted units stay out of the cart when eligibility ends",()=>{
  for(const cart of [{coffee:2,cookie:2},{gift:1,cookie:2}]){
    const {app,state}=setup(cart,[gift]);
    app.changeGift("all");
    assert.equal(state.cart.cookie,1);
    assert.equal(app.priceOrder().total,1020);
    app.removeItem(cart.gift?"gift":"coffee");
    assert.equal(state.cart.cookie,1);
    assert.equal(app.priceOrder().total,cart.gift?120:570);
    assert.equal(app.priceOrder().removedGifts.length,0);
  }
});

test("undo restores converted units and keeps paid extras separate",()=>{
  const {app,state}=setup({coffee:2,cookie:1},[gift]);
  app.changeGift("all");
  assert.equal(state.cart.cookie,undefined);
  app.addItem("cookie");
  assert.equal(app.priceOrder().total,1020);
  app.changeGift("all",true);
  assert.equal(app.priceOrder().total,1020);
  assert.equal(app.priceOrder().count,4);
  app.removeItem("coffee");
  assert.equal(state.cart.cookie,2);
  assert.equal(app.priceOrder().total,690);
});

test("decline and restore all handle multiple gifts, bundle sources and same-product gifts",()=>{
  const deal={...gift,items:[item("coffee"),item("coffee",1,true),item("cookie",2,true)]};
  const {app,state}=setup({coffee:1,gift:1},[deal]);
  const before=app.priceOrder();
  const key=before.lines.find(i=>i.free&&i.source==="tile"&&i.id==="cookie").key;
  app.changeGift(key);
  const partial=app.priceOrder();
  assert.equal(partial.lines.find(i=>i.key===key).qty,1);
  assert.equal(partial.lines.find(i=>i.free&&i.id==="cookie"&&i.source==="auto").qty,2);
  app.changeGift("all");
  assert.equal(app.priceOrder().count,2);
  assert.equal(app.priceOrder().total,900);
  assert.equal(app.priceOrder().discount,0);
  app.changeGift("all",true);
  assert.equal(app.priceOrder().count,before.count);
  assert.equal(app.priceOrder().discount,before.discount);
  app.changeGift("all");
  app.confirm=()=>true;
  app.clearOrder();
  assert.equal(state.cartGifts.length,0);
  app.addItem("gift");
  assert.equal(app.priceOrder().count,4);
});

test("an automatic gift cannot outweigh a lower bill or increase the discount threshold",()=>{
  for(const cart of [{coffee:2},{gift:1}]){
    const {app}=setup(cart,[gift,offer("percent",10,900),offer("amount",200,901)]);
    const order=app.priceOrder();
    assert.equal(order.total,810);
    assert.equal(order.count,2);
    assert.equal(order.subtotal,900);
    assert.equal(order.applied.kind,"percent");
    assert.equal(order.comparison.difference,90);
    assert.equal(order.hasBundles,false);
    assert.equal(order.items.some(i=>i.free||i.bundle),false);
    assert.equal(order.gifts.length,0);
    assert.equal(order.items[0].lineTotal,810);
  }
});

test("an existing cookie counts toward cash savings and can change the winning deal",()=>{
  for(const cart of [{coffee:2},{gift:1}]){
    const {app}=setup(cart,[gift,offer("percent",10)]);
    assert.equal(app.priceOrder().total,810);
    app.addItem("cookie");
    const order=app.priceOrder();
    assert.equal(order.total,900);
    assert.equal(order.count,3);
    assert.equal(order.comparison.difference,18);
    assert.equal(order.items.filter(i=>i.free).length,1);
    const key=order.lines.find(i=>i.free).key;
    app.changeGift(key);
    assert.equal(app.priceOrder().total,810);
    assert.equal(app.priceOrder().removedGifts.length,1);
    app.changeGift(key,true);
    assert.equal(app.priceOrder().total,900);
  }
});

test("a competing discount keeps manually ordered products and charges only their discounted prices",()=>{
  const {app}=setup({coffee:2,cookie:1},[gift,offer("percent",20)]);
  const order=app.priceOrder();
  assert.equal(order.total,816);
  assert.equal(order.subtotal,1020);
  assert.equal(order.count,3);
  assert.equal(order.items.find(i=>i.id==="cookie").lineTotal,96);
  assert.equal(order.comparison.difference,84);
});

test("discounts on selected products include tile components at regular prices and apply once",()=>{
  const {app}=setup({pair:2,cookie:1},[pair,offer("amount",100,960,[item("cookie")])]);
  const order=app.priceOrder();
  assert.equal(order.regularSubtotal,960);
  assert.equal(order.total,860);
  assert.equal(order.discount,100);
  assert.equal(order.lines.find(i=>i.id==="pair").price,420);
  assert.equal(order.items.filter(i=>i.id==="tea")[0].discount,0);
  assert.equal(order.items.reduce((s,i)=>s+app.cents(i.lineTotal),0),86000);
  assert.equal(order.comparison.difference,20);
});

test("ties retain the bundle, including at cent precision",()=>{
  for(const cart of [{tea:1,cookie:1},{pair:1}]){
    const {app,state}=setup(cart,[pair,offer("amount",40)]);
    assert.equal(app.priceOrder().hasBundles,true);
    assert.equal(app.priceOrder().comparison.difference,0);
    state.promotions[1].value=40.01;
    assert.equal(app.priceOrder().total,379.99);
    assert.equal(app.priceOrder().comparison.difference,0.01);
    state.promotions[1].value=39.99;
    assert.equal(app.priceOrder().total,380);
  }
});

test("competing bundles compare actual cash saved before competing with an offer",()=>{
  const pack={...offer("bundle",830,0,[item("coffee",2)]),id:"pack",name:"Two coffees"};
  const {app,state}=setup({coffee:2},[gift,pack,offer("amount",60)]);
  assert.equal(app.priceOrder().total,830);
  assert.equal(app.priceOrder().matches[0].deal.id,"pack");
  state.cart.cookie=1;
  assert.equal(app.priceOrder().total,900);
  assert.equal(app.priceOrder().matches[0].deal.id,"gift");
  state.promotions[2].value=125;
  assert.equal(app.priceOrder().total,895);
});

test("100% discount beats mixed one-tap and automatic bundles without giving extra gifts",()=>{
  const {app}=setup({gift:1,tea:1,cookie:1},[gift,pair,offer("percent",100)]);
  const order=app.priceOrder();
  assert.equal(order.total,0);
  assert.equal(order.count,4);
  assert.equal(order.discount,1320);
  assert.equal(order.items.some(i=>i.free),false);
});

test("cashier can select a higher-priced gift bundle, switch back or restore automatic pricing",()=>{
  for(const cart of [{coffee:2},{gift:1}]){
    const {app,state}=setup(cart,[gift,offer("percent",10)]);
    const auto=app.priceOrder();
    assert.equal(auto.total,810);
    assert.equal(auto.comparison.manual,false);
    assert.equal(auto.comparison.bundleTotal,900);
    assert.equal(auto.comparison.discountTotal,810);
    assert.equal(auto.comparison.freeItems[0],"1 × Cookie");
    app.chooseDeal("bundle");
    const selected=app.priceOrder();
    assert.equal(selected.total,900);
    assert.equal(selected.applied,null);
    assert.equal(selected.count,3);
    assert.equal(selected.items.filter(i=>i.free).length,1);
    assert.equal(app.loadState().dealChoice.mode,"bundle");
    assert.equal(app.buildExportConfig().dealChoice,undefined);
    app.chooseDeal("discount");
    assert.equal(app.priceOrder().total,810);
    assert.equal(app.priceOrder().count,2);
    assert.equal(app.priceOrder().comparison.manual,true);
    app.chooseDeal("bundle");
    app.chooseDeal("auto");
    assert.equal(state.dealChoice,null);
    assert.equal(app.priceOrder().total,810);
  }
});

test("switching a preselected item between paid and free never duplicates or discards it",()=>{
  const {app}=setup({coffee:2,cookie:1},[gift,offer("percent",10)]);
  assert.equal(app.priceOrder().hasBundles,true);
  for(let n=0;n<3;n++){
    app.chooseDeal("discount");
    const discounted=app.priceOrder();
    assert.equal(discounted.total,918);
    assert.equal(discounted.count,3);
    assert.equal(discounted.items.find(i=>i.id==="cookie").lineTotal,108);
    app.chooseDeal("bundle");
    const bundled=app.priceOrder();
    assert.equal(bundled.total,900);
    assert.equal(bundled.count,3);
    assert.equal(bundled.items.find(i=>i.id==="cookie").free,true);
  }
});

test("manual selection recalculates for repeats and expires when a deal stops qualifying",()=>{
  const {app,state}=setup({coffee:2},[gift,offer("amount",50,900)]);
  app.chooseDeal("bundle");
  app.addItem("coffee"); app.addItem("coffee");
  assert.equal(app.priceOrder().total,1800);
  assert.equal(app.priceOrder().comparison.discountTotal,1750);
  assert.equal(app.priceOrder().items.find(i=>i.free).qty,2);
  app.removeItem("coffee"); app.removeItem("coffee"); app.removeItem("coffee");
  assert.equal(state.dealChoice,null);
  app.addItem("coffee");
  assert.equal(app.priceOrder().total,850);
  app.chooseDeal("bundle");
  app.confirm=()=>true;
  app.clearOrder();
  assert.equal(state.dealChoice,null);
});

test("a different competing offer or a custom discount resets the manual choice",()=>{
  const {app,state}=setup({gift:1},[gift,offer("amount",40),offer("percent",10,1000)]);
  app.chooseDeal("bundle");
  app.addItem("tea");
  assert.equal(state.dealChoice,null);
  assert.equal(app.priceOrder().total,1080);
  app.chooseDeal("bundle");
  state.customDiscount=offer("amount",25);
  app.saveState();
  assert.equal(app.priceOrder().total,1175);
  assert.equal(app.priceOrder().comparison,undefined);
  assert.equal(state.dealChoice,null);
  state.customDiscount=null;
  assert.equal(app.priceOrder().total,1080);
});

test("declines survive switching and restoring the gift never stacks a discount",()=>{
  const {app}=setup({coffee:2},[gift,offer("percent",10)]);
  app.chooseDeal("bundle");
  app.changeGift("all");
  app.chooseDeal("discount");
  app.chooseDeal("bundle");
  assert.equal(app.priceOrder().count,2);
  assert.equal(app.priceOrder().removedGifts[0].qty,1);
  app.changeGift("all",true);
  assert.equal(app.priceOrder().total,900);
  assert.equal(app.priceOrder().count,3);
});

test("switching away and back keeps a separately tapped extra alongside the gift",()=>{
  const {app}=setup({coffee:2},[gift,offer("percent",10)]);
  app.chooseDeal("bundle");
  app.addItem("cookie");
  assert.equal(app.priceOrder().count,4);
  assert.equal(app.priceOrder().total,1020);
  app.chooseDeal("discount");
  assert.equal(app.priceOrder().count,3);
  assert.equal(app.priceOrder().total,918);
  app.chooseDeal("bundle");
  assert.equal(app.priceOrder().count,4);
  assert.equal(app.priceOrder().total,1020);
});

test("15% off up to Rs 300 starts at Rs 2,000 and stays capped on larger orders",()=>{
  const deal={...offer("percent",15,2000),maxDiscount:300};
  const {app,state}=setup({coffee:1},[deal]);
  for(const [price,total] of [[1999.99,1999.99],[2000,1700],[2500,2200],[4000,3700]]){
    state.products[0].price=price;
    assert.equal(app.priceOrder().total,total);
  }
  assert.match(app.discountLabel(deal),/15% off up to Rs 300 on orders of Rs/);
  state.promotions[0].maxDiscount=null;
  assert.equal(app.priceOrder().total,3400);
  assert.doesNotMatch(app.discountLabel(state.promotions[0]),/up to/);
});

test("the cap is shared across eligible lines and allocated to the cent",()=>{
  const deal={...offer("percent",15,2000,[item("coffee"),item("tea")]),maxDiscount:300.01};
  const {app,state}=setup({coffee:2,tea:2,cookie:5},[deal]);
  assert.equal(app.priceOrder().discount,225);
  state.cart.tea=5;
  const order=app.priceOrder();
  assert.equal(order.discount,300.01);
  assert.equal(order.items.find(i=>i.id==="cookie").discount,0);
  assert.equal(order.items.reduce((sum,i)=>sum+app.cents(i.discount),0),30001);
  assert.equal(order.total,2699.99);
});

test("capped savings compete with other discounts and both automatic and one-tap bundles",()=>{
  const capped={...offer("percent",20),maxDiscount:30};
  for(const cart of [{pair:1},{tea:1,cookie:1}]){
    const {app,state}=setup(cart,[pair,capped,offer("amount",35)]);
    const order=app.priceOrder();
    assert.equal(order.total,380);
    assert.equal(order.comparison.discountTotal,385);
    state.promotions.pop();
    assert.equal(app.priceOrder().comparison.discountTotal,390);
    app.chooseDeal("discount");
    assert.equal(app.priceOrder().total,390);
    state.customDiscount={...offer("percent",50),maxDiscount:21.25};
    assert.equal(app.priceOrder().total,398.75);
  }
});

test("backups preserve caps and prevent older readers from silently ignoring them",()=>{
  const {app,state}=setup({},[offer("percent",15,2000,[item("coffee")])]);
  const legacy=app.buildExportConfig();
  assert.equal(legacy.configVersion,2);
  assert.equal(app.validateImportedConfig(legacy).promotions[0].maxDiscount,null);
  state.promotions[0].maxDiscount=300.25;
  const data=JSON.parse(JSON.stringify(app.buildExportConfig()));
  assert.equal(data.configVersion,3);
  const copy=app.validateImportedConfig(data);
  assert.equal(copy.promotions[0].maxDiscount,300.25);
  assert.equal(copy.promotions[0].items[0].id,copy.products[0].id);
  for(const invalid of [0,-1,0.001,"300",true,{}]){
    data.promotions[0].maxDiscount=invalid;
    assert.throws(()=>app.validateImportedConfig(data),/maximum/);
  }
  for(const d of [gift,offer("amount",15)]){
    assert.throws(()=>app.validateDeal({...d,maxDiscount:10},products),/maximum/);
  }
});
