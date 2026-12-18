"use strict";

const express=require("express");
const fs=require("fs");
const os=require("os");
const path=require("path");
const crypto=require("crypto");
const multer=require("multer");
const cloudinary=require("cloudinary").v2;
const {requireAuth}=require("../auth-postgres");
const {queryOne}=require("../postgres");
const videos=require("../repositories/videos");

const router=express.Router();
const CATEGORIES=["Education","Gaming","Technology","Entertainment","Sports","Music","News","Lifestyle","Other"];
const positiveId=value=>{const id=Number(value);return Number.isSafeInteger(id)&&id>0?id:null;};
const ready=()=>["CLOUDINARY_CLOUD_NAME","CLOUDINARY_API_KEY","CLOUDINARY_API_SECRET"].every(k=>typeof process.env[k]==="string"&&process.env[k].trim());
function configure(){cloudinary.config({cloud_name:process.env.CLOUDINARY_CLOUD_NAME,api_key:process.env.CLOUDINARY_API_KEY,api_secret:process.env.CLOUDINARY_API_SECRET});}
const upload=multer({storage:multer.diskStorage({destination:os.tmpdir(),filename:(req,file,cb)=>cb(null,"chatspace-video-"+crypto.randomBytes(16).toString("hex")+path.extname(file.originalname).slice(0,10))}),limits:{fileSize:500*1024*1024,files:1},fileFilter:(req,file,cb)=>["video/mp4","video/webm","video/quicktime","video/ogg"].includes(file.mimetype)?cb(null,true):cb(new Error("Upload an MP4, WebM, MOV, or OGG video."))});

router.get("/api/videos",requireAuth,async(req,res)=>{
  try{
    const search=typeof req.query.q==="string"?req.query.q.trim().slice(0,100):"";
    const category=CATEGORIES.includes(req.query.category)?req.query.category:"";
    const limit=Math.min(50,Math.max(1,Number(req.query.limit)||30));
    const offset=Math.min(10000,Math.max(0,Number(req.query.offset)||0));
    res.json({videos:await videos.listPublic({search,category,limit,offset})});
  }catch(error){console.error("Video discovery:",error.message);res.status(500).json({error:"Could not load videos."});}
});

router.get("/api/videos/:id",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid video."});
  try{const video=await videos.findPublic(id);if(!video)return res.status(404).json({error:"Video not found."});res.json({video,comments:await videos.listComments(id)});}
  catch(error){console.error("Video detail:",error.message);res.status(500).json({error:"Could not load this video."});}
});

router.post("/api/videos/upload",requireAuth,(req,res,next)=>{
  if(!ready())return res.status(503).json({error:"Video storage is not configured yet."});
  upload.single("video")(req,res,error=>{if(error)return res.status(error.code==="LIMIT_FILE_SIZE"?413:400).json({error:error.message||"Could not receive video."});next();});
},async(req,res)=>{
  if(!req.file)return res.status(400).json({error:"Choose a video file."});
  const title=typeof req.body.title==="string"?req.body.title.trim().slice(0,120):"";
  const description=typeof req.body.description==="string"?req.body.description.trim().slice(0,5000):"";
  const category=CATEGORIES.includes(req.body.category)?req.body.category:"Other";
  const visibility=["public","unlisted","private"].includes(req.body.visibility)?req.body.visibility:"public";
  if(title.length<2){fs.promises.unlink(req.file.path).catch(()=>{});return res.status(400).json({error:"Video title must be at least 2 characters."});}
  configure();let asset=null;
  try{
    const uploaded=await new Promise((resolve,reject)=>{
      const stream=cloudinary.uploader.upload_chunked_stream({resource_type:"video",folder:"chatspace/videos",chunk_size:20000000},(err,result)=>err?reject(err):resolve(result));
      fs.createReadStream(req.file.path).on("error",reject).pipe(stream);
    });
    asset=uploaded;
    if(!uploaded?.secure_url||!uploaded?.public_id||!Number.isFinite(Number(uploaded.duration))||Number(uploaded.duration)<=0)throw new Error("Video storage did not return valid video metadata.");
    const saved=await videos.publish(Number(req.session.user.id),{title,description,videoUrl:uploaded.secure_url,cloudinaryPublicId:uploaded.public_id,thumbnailUrl:uploaded.secure_url.replace(/\.mp4(?:\?.*)?$/,".jpg"),category,visibility,durationSeconds:Math.max(1,Math.round(Number(uploaded.duration)))});
    asset=null;
    res.status(201).json({message:"Video published.",video:{id:Number(saved.id),title:saved.title,visibility:saved.visibility}});
  }catch(error){
    if(asset?.public_id)await cloudinary.uploader.destroy(asset.public_id,{resource_type:"video"}).catch(()=>{});
    console.error("Long-form video upload:",error.message);
    res.status(502).json({error:"Video upload failed. Check storage settings and try again."});
  }finally{fs.promises.unlink(req.file.path).catch(()=>{});}
});

router.post("/api/videos/:id/view",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid video."});
  try{if(!(await videos.findPublic(id)))return res.status(404).json({error:"Video not found."});res.json({recorded:await videos.recordView(id,Number(req.session.user.id))});}
  catch(error){console.error("Video view:",error.message);res.status(500).json({error:"Could not record view."});}
});

router.get("/api/videos/:id/comments",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid video."});
  try{const video=await queryOne("SELECT comments_enabled FROM videos WHERE id=$1 AND status='published' AND visibility IN ('public','unlisted')",[id]);if(!video)return res.status(404).json({error:"Video not found."});if(!video.comments_enabled)return res.json({comments:[],disabled:true});res.json({comments:await videos.listComments(id),disabled:false});}
  catch(error){console.error("Video comments:",error.message);res.status(500).json({error:"Could not load comments."});}
});

router.post("/api/videos/:id/comments",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);const text=typeof req.body?.text==="string"?req.body.text.trim().slice(0,1000):"";
  if(!id||!text)return res.status(400).json({error:"Write a comment first."});
  try{const comment=await videos.addComment(id,Number(req.session.user.id),text);if(!comment)return res.status(403).json({error:"Comments are disabled for this video."});res.status(201).json({comment});}
  catch(error){console.error("Add video comment:",error.message);res.status(500).json({error:"Could not add comment."});}
});

router.post("/api/channels/:id/subscribe",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid channel."});
  try{if(!(await queryOne("SELECT id FROM users WHERE id=$1",[id])))return res.status(404).json({error:"Channel not found."});const result=await videos.toggleSubscription(Number(req.session.user.id),id);res.json(result);}
  catch(error){if(error.message==="SELF_SUBSCRIBE")return res.status(400).json({error:"You cannot subscribe to your own channel."});console.error("Channel subscribe:",error.message);res.status(500).json({error:"Could not update subscription."});}
});

router.get("/api/channels/:id",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid channel."});
  try{const channel=await videos.channel(id,Number(req.session.user.id));if(!channel)return res.status(404).json({error:"Channel not found."});res.json({channel,videos:await videos.creatorVideos(id,Number(req.session.user.id))});}
  catch(error){console.error("Channel profile:",error.message);res.status(500).json({error:"Could not load channel."});}
});

router.patch("/api/videos/:id",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid video."});
  const title=typeof req.body?.title==="string"?req.body.title.trim().slice(0,120):"";
  const description=typeof req.body?.description==="string"?req.body.description.trim().slice(0,5000):"";
  const visibility=["public","unlisted","private"].includes(req.body?.visibility)?req.body.visibility:null;
  if(title.length<2||!visibility||typeof req.body?.commentsEnabled!=="boolean")return res.status(400).json({error:"Provide a title, visibility, and comments setting."});
  try{const saved=await videos.setSettings(id,Number(req.session.user.id),{title,description,visibility,commentsEnabled:req.body.commentsEnabled});if(!saved)return res.status(404).json({error:"Video not found on your channel."});res.json({message:"Video settings saved."});}
  catch(error){console.error("Video settings:",error.message);res.status(500).json({error:"Could not save video settings."});}
});

router.delete("/api/videos/:id",requireAuth,async(req,res)=>{
  const id=positiveId(req.params.id);if(!id)return res.status(400).json({error:"Invalid video."});
  try{const removed=await videos.softDelete(id,Number(req.session.user.id));if(!removed)return res.status(404).json({error:"Video not found on your channel."});if(removed.cloudinary_public_id&&ready()){configure();await cloudinary.uploader.destroy(removed.cloudinary_public_id,{resource_type:"video"}).catch(error=>console.error("Video asset cleanup:",error.message));}res.json({message:"Video removed from your channel."});}
  catch(error){console.error("Delete video:",error.message);res.status(500).json({error:"Could not delete video."});}
});

module.exports=router;
