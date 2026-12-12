import type { APIRoute } from "astro";
export const prerender = false;
const API = "https://api.nukavsevmeste.org";
const map: Record<string,string> = {а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"h",ц:"ts",ч:"ch",ш:"sh",щ:"sch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya"};
const slugify=(value:string)=>value.toLocaleLowerCase("ru").replace(/[а-яё]/g,ch=>map[ch]??ch).replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,150)||"participant";
const hidden=(value:unknown)=>value===true||value===1||["true","1"].includes(String(value??"").trim().toLowerCase());
const escapeXml=(value:string)=>value.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");
export const GET: APIRoute = async () => {
 try {
  const response=await fetch(API+"/api/participants",{headers:{accept:"application/json"}});
  if(!response.ok)throw new Error("Participant API unavailable");
  const data=await response.json() as {participants?:Array<Record<string,unknown>>};
  const urls=new Set(["https://nukavsevmeste.org/","https://nukavsevmeste.org/rating/","https://nukavsevmeste.org/profiles/","https://nukavsevmeste.org/experts/","https://nukavsevmeste.org/winners/","https://nukavsevmeste.org/seasons/","https://nukavsevmeste.org/maps/"]);
  for(const person of (data.participants??[]).filter(item=>item&&!hidden(item.hidden))){
   const name=(String(person.firstName??"")+" "+String(person.lastName??"")).trim();
   if(name)urls.add("https://nukavsevmeste.org/profiles/"+slugify(name)+"/");
  }
  const body='<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+[...urls].sort().map(url=>"  <url><loc>"+escapeXml(url)+"</loc></url>").join("\n")+"\n</urlset>";
  return new Response(body,{headers:{"content-type":"application/xml; charset=utf-8","cache-control":"public, max-age=300, s-maxage=600, stale-while-revalidate=3600","x-content-type-options":"nosniff"}});
 } catch(error) {
  console.error("Profile sitemap unavailable",error);
  return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>',{status:503,headers:{"content-type":"application/xml; charset=utf-8","cache-control":"no-store"}});
 }
};